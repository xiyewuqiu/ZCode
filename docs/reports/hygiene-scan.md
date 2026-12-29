# 仓库卫生扫描报告（Wave 5 v2，基线 a3b97873）

**基线：`wave5/wave4-baseline` / `a3b97873`（2026-12-29）。** 本报告只扫描当前检出的仓库卫生项，覆盖零密钥零隐私、待办与占位、冲突标记、临时/构建垃圾、忽略文件与提交卫生、过时引用与死链、换行与空白、日志规范；只创建/更新本报告，未修改源码、规格、其他报告或 `HANDOFF.md`，未做 Git 写入。

## 判定口径

- **已核实（静态）**：基于当前 HEAD 的 `git ls-files`、`git grep`、`git ls-files --eol`、`git log`、工作树文件内容与白名单静态脚本；行号均从 1 起，路径相对仓库根目录。
- **未验证**：未运行测试、构建、类型检查、lint、knip、freshness、全量 `architecture:check` 或 CI `Verify`；未做运行时验证；未做 Git 全历史正文扫描或高熵密钥扫描；未联网核验文档外链。
- **分级**：**阻断**（泄密、冲突未解、门禁必然失败或数据损坏）；**警告**（活跃文档/配置误导、可复现的约定偏离）；**观察**（历史遗留、环境差异、已声明保留项或低风险候选）。
- **脱敏与排除**：报告不抄录任何疑似密钥、真实邮箱或个人路径值；第三方上游文档（`docs/electron/`、`docs/webdriverio/`、`docs/knip/`）、`THIRD-PARTY-NOTICES.md` 许可正文和内置插件外部资源按边界排除，单独说明处除外。

## 1. 分级汇总

| 级别 | 数量 | 结论 |
| --- | ---: | --- |
| 阻断 | 0 | 未发现真实密钥/令牌/私钥、未解冲突标记、可复现的垃圾文件入库或门禁阻断项；白名单静态检查全部通过 |
| 警告 | 6 | 主要是已删除脚本/目录与缺失 skill 的过时引用、活跃测试文档死链、技能链接路径错误、服务层直接 `console.warn` |
| 观察 | 8 | 待办/模板占位、第三方元数据中的作者邮箱、提交作者身份、Windows 换行差异、忽略的本地产物、测试 fixture 日志、历史文档死链、生产源码直接 console 存量 |

关键总数：跟踪文件 **18,978**（Markdown **3,276**）；真实密钥 **0**；冲突标记 **0**（第三方许可 `=======` 为预期文本除外）；待办扫描原始命中 `TODO 152 / FIXME 4 / XXX 8 / TBD 18`；手工相对链接扫描 **151 个缺失目标 / 47 个文件**；`git diff --check` 干净。

## 2. 发现清单（相对路径:行 → 类别 → 发现 → 风险）

### 2.1 警告

| 位置 | 类别 | 发现 | 风险 |
| --- | --- | --- | --- |
| `.gitignore:50,61,78`；`docs/monitoring/process-resource-telemetry.md:522-525,708,763`；`docs/desktop/e2e-process-lifecycle.md:43,48`；`docs/e2e-author-stats-daily-bitable.md:40,57`；`docs/monitoring/e2e-metrics-bitable-dashboard.md:5`；`docs/git/release-build-publish-separation.md:57,59`；`docs/desktop/zcode-preview-packaging.md:10,52,214,311`；`docs/ci-cache-strategy.md:24,54-63`；`docs/superpowers/plans/2026-08-20-cua-permission-drag-onboarding.md:744`；`docs/architecture/r3-source-server-remote-open-issues.md:88-90,311` | R7 过时引用 | 大量引用当前不存在的 `scripts/ci/`、`harness/remote/`、`.gitlab/ci/`、`scripts/sync-test-builtin-provider-config.mjs`、`scripts/validate-release-artifacts.mjs` 等路径/命令；`docs/product-capability-map-engineering-infrastructure.md:14-17` 已说明这些目录与脚本已删除，但 `.gitignore:50` 仍称 `scripts/ci/ci-repo-hygiene.mjs` 在 CI 第一站执行 | 警告：活跃说明和配置注释误导 agent/维护者执行不存在的命令；不影响当前运行时)
| `docs/agents/instruction-maintenance.md:75`；`docs/builtin-provider-maintenance/delivery.md:19-21` | R7 缺失 skill | `docs/agents/instruction-maintenance.md:75` 链接 `../../.agents/skills/zcode-mr/SKILL.md`，但 `.agents/skills/zcode-mr/` 目录不存在；`delivery.md:21` 仍要求执行 `python3 .agents/skills/zcode-mr/scripts/zcode_git_workflow.py ...`；`docs/reports/quality-audit.md:53` 已记录同一断链，当前 HEAD 仍未收口 | 警告：MR 流程文档不可执行 |
| `docs/testing/e2e-business-scenarios.md:119-222`；`docs/testing/conversation-session-e2e-coverage-matrix.md:1600,1627,7748-7754,7770-7828`；`docs/conversation-session-case-catalog.md:4882,5537,5580,5652,5680,5766,5782` | R7 活跃文档死链 | `e2e-business-scenarios.md` 有 21 个指向已不存在 `packages/desktop/test/e2e/...` 目录的链接；`conversation-session-e2e-coverage-matrix.md` 有 15 个指向已退役/不存在测试文件的链接；`case-catalog.md` 多处仍给出已缺失的 `harness/remote/run-local-docker.mjs` 复现命令 | 警告：测试导航和复现指令失真 |
| `.agents/skills/react-best-practices/AGENTS.md:116,219,892`；`apps/zcode-cli/.agents/skills/vercel-react-best-practices/AGENTS.md:116,219,892` | R7 技能文档死链 | 两处副本的 6 个链接写成 `./async-defer-await.md`、`./async-cheap-condition-before-await.md`、`./server-hoist-static-io.md`，实际文件均位于同目录 `rules/` 下（3 个目标均存在），缺少 `rules/` 前缀 | 警告：技能参考文档 6 处断链 |
| `docs/remote/README.md:37,60`；`docs/side-pane-terminal-session-keepalive.md:3`；`docs/builtin-provider-maintenance/configuration.md:38`；`docs/cua/2026-10-16-windows-input-s3-dispatch-plan.md:11`；`docs/bigmodel-coding-plan-subscription.md:48`；`docs/document-skills-plugin.md:16,61,68`；`docs/git/checkpoint-service-foundation.md:83,334`；`docs/coding-plan/overseas-credits-pack-prototype.md:129-130` | R7 散落活跃死链 | 目标文件缺失或相对路径错误。例：`side-pane-terminal-session-keepalive.md:3` 用 `../ui/side-pane-terminal-tabs.md`，实际文件是 `docs/ui/side-pane-terminal-tabs.md`；`configuration.md:38` 链接的 `scripts/sync-test-builtin-provider-config.mjs` 不存在（`docs/ai/instruction-contract.md:17` 已把该脚本列为“根本不存在”的反例）；`document-skills-plugin.md:61,68` 的 `preinstalled-tools/` 文档缺失 | 警告：活跃文档导航失败 |
| `packages/services/src/model-provider/providerFacadeServices.ts:280` | R6 日志规范 | 服务层直接 `console.warn(message)`，未使用统一 `createServiceLogger`；`packages/desktop/src/renderer/src/plugin-sandbox/aliasRuntime.ts:158` 与 `main.ts:35,50,71` 另有 4 处直接 `console.warn`（沙箱独立上下文，是否接入统一日志待确认，列入观察 O7） | 警告（低）：日志格式与采集口径不统一 |

### 2.2 观察

| 位置 | 类别 | 发现 | 风险 |
| --- | --- | --- | --- |
| 全仓（排除 `THIRD-PARTY-NOTICES.md`、`pnpm-lock.yaml`、`docs/reports/*`） | R7 待办标记 | 原始 `TODO` 152 处、`FIXME` 4 处、`XXX` 8 处、`TBD` 18 处；`FIXME`/`XXX`/`TBD` 均为测试夹具、技能文本、模板或文档叙述，不是未完成代码标记。第一方生产源码 TODO 注释共 3 处：`apps/zcode-cli/packages/core/src/agent/session-history-hydrator.ts:131`、`packages/desktop/src/main/desktopOAuthDeepLink.ts:73`、`packages/shared/src/node.ts:15`；另 `packages/android/app/src/main/res/xml/data_extraction_rules.xml:8` 为 Android 模板注释，`scripts/architecture/adopt.mjs:51,60` 为生成器模板文本（有意） | 观察：3 处生产 TODO 属已记录技术债；其中 `session-history-hydrator.ts:131` 对应 `docs/issues/silent-reminder-entry-time/01-tool-call-response-time-after-cold-resume.md:46` 的保留决策 |
| `apps/zcode-cli/docs/plan/trajectory/completed/user-message-provider-request-merge-plan.md:95`；`docs/conversation-session-case-catalog.md:4586`；`docs/testing/conversation-session-e2e-coverage-matrix.md:4959`；`docs/cua/2026-10-13-windows-input-delivery-spec.md:618`；`docs/runtime-tools/embedded-search-native-build.md:192`；`docs/knip/docs/scripts/generate-plugin-docs.ts:96` | R7 占位/待办 | 已完成轨迹计划仍留未勾选 `TODO` 条目；目录/矩阵保留“见 TODO”占位；存在明确记录的 spec-实现漂移 TODO、后续构建 TODO 和 vendored knip 文档 TODO | 观察：交接文档需人工判断是否仍有效；不属于活跃源码占位 |
| `THIRD-PARTY-NOTICES.md:46423`；`.gitattributes:18-20` | R7 冲突标记 | `git grep` 检出唯一行首 `=======` 位于 `THIRD-PARTY-NOTICES.md:46423`，是许可正文的 Markdown 标题下划线；`.gitattributes:18-20` 已以 `-text -whitespace` 说明该文件逐字节保存 | 观察：非合并冲突；其余文件冲突标记为 0 |
| `packages/desktop/test/e2e/fixtures/fs/conversation-session/conversation-session-open-file-attachment/sample.log:1`；`.gitignore:89` | R7 临时/构建垃圾 | 唯一被 `.gitignore` 的 `*.log` 规则命中却已跟踪的文件是该 E2E 夹具日志（有意的测试输入）；未发现 `.DS_Store`、`*.tmp`、`*.bak`、构建目录等意外入库文件。本机另有 159 条 ignored 条目（`node_modules/`、`dist/`、`*.tsbuildinfo`、`.tmp-agent/`、`.zcode/`、`HANDOFF.md` 等），均未进入索引，`git status --porcelain --untracked-files=all` 为空 | 观察：夹具日志属有意保留；`*.log` 忽略规则仍可能遮蔽未来调试日志，合入前需人工确认 |
| `.gitignore:1-92`；`.npmrc:1-2`；最近 50 条提交作者 | R7 忽略/提交卫生 | `.gitignore` 覆盖依赖、构建、缓存、日志、临时 agent 目录和环境文件；`.env`、`.env.local`、`.env.*.local` 被忽略，`.env.development`/`.env.production` 为有意跟踪的公开配置。`.npmrc` 仅含 `node-linker=hoisted` 与公共 npm registry，无认证令牌。最近 100 条提交标题无 WIP/fixup/temp/squash；跟踪文件 18,978 个。最近 50 条提交作者中 44 条为 GitHub noreply 身份、6 条为个人 Gmail 身份（值已脱敏）；`THIRD-PARTY-NOTICES.md` 含大量上游版权邮箱（许可正文，排除） | 观察：无提交垃圾；提交历史及第三方插件清单存在公开个人联系邮箱（见下），非凭据 |
| `.env.development:1-5`；`.env.production:2-6`；`.env.example:2-22`；`.env.e2e.local.example:2-7`；`apps/zcode-cli/.env.template:1`；`packages/desktop/scripts/cli-diagnostic-evidence-smoke.mjs:442-443`；`apps/zcode-cli/packages/adapters/tests/plugins.test.ts:901,3429,3456,3458`；`apps/zcode-cli/packages/core/tests/webfetch-tool.test.ts:664`；`apps/zcode-cli/packages/superpowers-plugin/.zcode-plugin/plugin.json:7` | R7 零密钥零隐私 | 未发现真实 API key、token 前缀或私钥头：`.env.development`/`.env.production` 仅含公开产品端点与 OAuth 公开 client_id（`.env.production:2`、`.env.example:6` 明确注释“不是 secret”，值未抄录）；`.env.e2e.local.example:5`、`apps/zcode-cli/.env.template:1` 为空/占位值；`cli-diagnostic-evidence-smoke.mjs:442-443` 是带 `FAKE_SECRET` 占位标记的脱敏测试；`plugins.test.ts`、`webfetch-tool.test.ts` 使用合成 `private-secret`/`secret` 测试值。扫描敏感文件名未发现已跟踪的 `.pem`/`.key`/`credentials.json`/`id_rsa` 等，`.npmrc` 无令牌。第三方插件清单 `plugin.json:7` 含上游作者公开邮箱（已脱敏）；无第一方真实用户邮箱 | 观察：公开 OAuth 标识与测试占位值非密钥；后续若向已跟踪 `.env.development`/`.env.production` 写入密钥会绕过 `.gitignore`，合入评审需留意。未做 Git 历史正文和熵扫描 |
| 路径/内网示例 | R7 零隐私 | 个人路径扫描只发现通用合成用户名（如 `C:\Users\dev`、`/Users/dev`、`/home/user`、`C:\Users\me`），代表 `apps/dev-docs/src/data/protocolDocs.ts:1129-1130`、`apps/zcode-cli/packages/adapters/tests/bash-startup-script.test.ts:67`；无真实用户主目录。内网样例外网地址仅见文档/测试示例：`docs/architecture/intranet-probe.md:42`、`docs/mobile-remote-control-android.md:47`、`docs/superpowers/specs/2026-04-28-web-remote-login-design.md:87-88,435`、`apps/zcode-cli/packages/core/src/subagent/persistent-memory-prompt.ts:73-74`（`grafana.internal` 提示词示例）、`packages/android/app/src/androidTest/java/com/example/zcode_mobile/ExampleInstrumentedTest.kt:41-42`；`.env.example:20-22` 的内网变量为空占位 | 观察：未见真实内网主机或凭据；示例 IP/主机名不应作为生产配置依据 |
| 全仓 EOL/空白（`.gitattributes:1-35`） | R7 换行与空白 | 当前 Windows 工作树 `core.autocrlf=true`：`git ls-files --eol` 为 `14,642 i/lf w/crlf`、`1,804 i/lf w/lf`、`10 i/lf w/mixed`、`1 i/mixed w/mixed`（`THIRD-PARTY-NOTICES.md`）、`5 i/crlf w/crlf`（`gradlew.bat` 与 vendor 许可文本）、`2,293 i/none w/none`、`223 i/-text w/-text`。索引中文本换行已归一为 LF，工作树 10 个 mixed 文件（`.gitignore`、7 个 `apps/zcode-cli/packages/tui/tests/tui-*.test.ts`、`docs/specs/project-editor-dialog-ui.md`、`packages/context-engine/src/sqliteQueries.ts`）；`.gitattributes:1-35` 强制的 463 个 `*.mjs`/`*.sh` 均为 `i/lf w/lf`。`git diff --check` 通过；未发现 `.editorconfig`。尾随空白 44 行 / 7 文件，全部位于内置插件技能资源（4 个 design 示例 HTML、`design-resources/design-systems/BRAND-DISCLAIMER.md`、docx/pdf 的 `env_setup/setup_mac_linux.sh`）；`design-resources` 在 `.gitattributes:33` 已声明 `-whitespace linguist-vendored`，第一方应用源码为 0 | 观察：working tree mixed EOL 由 Windows 检出/编辑产生，索引与 diff 无异常；仓库无 `.editorconfig`，新文件需依赖 `.gitattributes` 与编辑器设置 |
| `packages/ui/src/logger.ts:34-37`；`packages/ui/src/lib/patchDiffPreview.ts:379`；`packages/ui/AGENTS.md:21`；`packages/desktop/src/renderer/src/plugin-sandbox/aliasRuntime.ts:158`；`main.ts:35,50,71`；`packages/ui/src/terminal/sidePaneTerminalSessionRegistry.ts:135` | R6 日志规范 | UI 代码实际直接 `console.*` 调用为 **0**：`packages/ui/src/logger.ts:34-37` 是唯一 console 适配出口，`patchDiffPreview.ts:379` 只是注释文本；`window.zcode?.log` 在源码中无直接调用（仅 `packages/ui/AGENTS.md:21` 规范说明与 `logger.ts:56-62` 的 preload 适配封装）。生产源码（排除测试/logger/vendor/bundled）检索到 53 行 console 命中，其中 1 行是上述 UI 注释，实际直接调用 **52** 处：`packages/server/src` 34、`apps/zcode-cli/tools` 5、`packages/desktop/src` 4、`apps/zcode-cli/packages` 4、`packages/zcode-server-cli/src` 2、`packages/stream-animate/src` 2、`packages/services/src` 1；沙箱 4 处已在上表说明 | 观察：UI 直接 console 违规为 0；沙箱 4 处属独立执行上下文待确认，服务层 1 处列警告；其余多为 server/CLI 入口日志 |
| 手工相对链接扫描（2,525 份非上游 Markdown，4,424 条相对链接） | R7 死链统计 | 151 个目标不存在，分布于 47 个文件。活跃/半活跃代表见上表；历史或迁移说明占多数：`docs/working-memory/provider-refactor/steps/todo-104-pre-release-schema-review.md:248-1249` 18 处、`docs/issues/` 合计 31 处（大量 `.e2e-artifacts/...` 临时证据和已退役测试）、`docs/subagent-runtime-refresh.md:190,214,250,258,263` 5 处、`docs/analysis/credentials-json-code-audit.md:1-13` 明确声明行号只对应旧基线（有意保留历史）；`docs/issues/remote-connection-ux/07-ssh-agent-default-key-evaluation.md` 10 处指向已移动测试/harness；模板占位如 `.agents/skills/dogfood/templates/dogfood-report-template.md:49-58` 4 个截图占位、`docs/ui/shared-image-preview-dialog.md:252` 示例图片缺失 | 观察：历史证据与模板占位不构成运行时缺陷；但当前无死链门禁（`check-doc-scripts` 只查 pnpm 脚本名，`check-stale-doc-phrases` 只查登记短语），活跃文档断链需按警告项清理 |

## 3. 白名单静态证据（实际执行）

| 命令 | 结果 |
| --- | --- |
| `node scripts/architecture/architecture-check.mjs check --changed` | `architecture: OK`；`base: merge-base upstream origin/wave5/wave4-baseline`；`violations: 0`；`baseline: 0`；`new: 0`；退出码 0 |
| `node scripts/check-package-exports.mjs` | `✓ package exports 全部可解析（检查 53 个包）`；退出码 0 |
| `node scripts/check-doc-scripts.mjs` | `✓ 已检查 1742 份文档的脚本引用，未发现阻断项。`；另有 71 处非阻断裸脚本名提示；退出码 0 |
| `node scripts/check-stale-doc-phrases.mjs` | `No stale doc phrases in 2388 files.`；退出码 0 |
| `git diff --check` | 无输出；退出码 0 |

补充只读扫描口径：使用 `git grep` 扫描敏感模式、待办/占位、冲突标记、console 与内部地址；使用 `git ls-files --eol`、`git ls-files -ci --exclude-standard`、`git status --porcelain`、`git log` 检查换行、忽略与提交卫生；使用只读脚本统计 Markdown 相对链接。以上均不代表运行时验证，也未替代未执行的 CI `Verify`。

## 4. 未覆盖与残留风险

- 未运行测试、构建、类型检查、lint、knip、freshness 或全量架构检查；未执行 Git 写入，因此未验证推送后的 `Verify` 结论。
- 未做 Git 全历史正文秘密扫描、令牌熵扫描、第三方依赖许可二次核验或联网外链检查；`THIRD-PARTY-NOTICES.md`、上游文档目录与内置插件技能资源中的相似模式未逐条纳入。
- 相对链接扫描是启发式只读统计，覆盖 2,525 份非上游 Markdown，未跟踪未提交文件，也未覆盖 `/` 开头站点路径、`plugin://`、`file:` 与模板占位；结果应与 W1–W5 及历史文档说明一起判断。
- 未修改任何发现项：过时引用、死链、TODO 与日志候选均只登记，不改变协议语义、默认行为或公共导出。

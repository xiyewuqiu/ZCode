# 质量审计报告（Wave 5 v2，基线 `wave5/wave4-baseline` / `62c23e83`）

**基线：`62c23e83`（2026-12-29）。** 本报告按 R1–R7 核查当前检出的质量整理状态，重点给出 R3–R7 的可复核证据、统计、本轮静态核实已收口项与残留风险。本轮只创建/校准本报告文件；未修改源码、规格、其他报告或 `HANDOFF.md`，未做 Git 写入。

## 口径

- **静态核实**：证据来自当前 HEAD 源码、规格/文档文本和脚本检查结果。行号从 1 起，路径相对仓库根目录。
- **未执行运行时验证**：按任务约束未运行测试、构建、类型检查、lint、knip、freshness 或全量 Verify；任何「通过」只指白名单静态脚本，不代表产品行为或场景验收已运行通过。
- **启发式边界**：超长文件按行数直接统计；超长函数用 TypeScript AST 统计函数声明/方法/箭头函数/函数表达式跨度；重复代码按函数体空白归一化哈希比对。未运行 `knip`，因此「死码」只列有明确退役/兼容注释的高置信项，不宣称穷尽所有未使用导出。
- **R1/R2 边界**：R1（行为等价/回归）与 R2（协议/契约变更）不在本轮静态整理范围内；本轮未发现需要上报的源码行为变更，但未执行运行时验证。

## 汇总

| 维度 | 静态发现 | 本轮处置 | 风险 |
| --- | --- | --- | --- |
| R3 重复/死码 | 17 组重复函数体；`usePrefersReducedMotion` 5 处副本；1 组插件脚本 README 4 份同文；兼容性退役常量/模块仍有引用 | 只登记证据，不改源码 | 重复实现存在长期漂移风险；死码清理受公共导出兼容约束 |
| R4 超长文件/函数 | 生产 TS/JS 文件 >800 行 161 个（6,029 个）；生产 `.ts/.tsx` 中 >120 行函数节点 1,150 个，其中顶层声明/方法/顶层箭头 959 个 | 只登记统计与典型项，不拆分 | 超大 service/组件与巨型工厂函数维护成本高，重构需单独排期 |
| R5 旧称 | 旧 `/remote` 已显式退役；`restore-legacy-sessions` 已过滤；旧图标名 0 引用；旧 CI job 名仅保留历史映射表 | 已核实无活跃旧入口；不改文档历史表 | `zcode-protocol-legacy-types` 仍被 17 处源码引用；历史别名匹配保留为兼容路径 |
| R6 文案/日志/注释 | UI 源码除 `logger.ts` 外 0 处直接 console；生产源码共 53 处直接 console；源内待办标记 3 处；文档旧短语检查 0 命中 | 只登记，不改日志/文案 | 少数非 UI 入口/沙箱仍有直接 console；3 处待办注释仍未闭环 |
| R7 状态与引用 | 活跃文档 104 个失效相对链接（17 个 vendored electron、20 个示例/伪链接、67 个真实失效或前缀错误）；全 docs 含历史目录共 377 个 | 抽样核实并登记，不改文档 | 覆盖矩阵、规格补充与报告引用漂移，影响导航与追溯，不影响运行时行为 |

## 核查清单（`相对路径:行` → R → 发现 → 风险）

| 证据（相对路径:行） | R | 发现 | 风险 / 处置 |
| --- | --- | --- | --- |
| `apps/zcode-cli/packages/core/src/tool/handlers/edit.ts:445-465`；`apps/zcode-cli/packages/core/src/tool/levenshtein.ts:2-22` | R3 | `edit.ts` 内本地 `levenshteinDistance` 与共享工具函数逐行相同；`read.ts`/`skill.ts`/`edit-matchers.ts` 已复用共享实现 | 中：两套算法可能漂移；只登记不修改 |
| `apps/zcode-cli/packages/adapters/src/model/runner-generate.ts:722-756`；`apps/zcode-cli/packages/adapters/src/model/runner-stream.ts:1766-1801` | R3 | `publishRetryScheduledStatus` 两份 35/36 行实现同体 | 中：重试状态上报逻辑重复 |
| `packages/services/src/plugin-sync/pluginSyncArchive.ts:207-232`；`packages/services/src/skill-sync/skillSyncArchive.ts:245-270` | R3 | `createTarHeader` 26 行实现重复 | 中：归档格式变更需双改 |
| `packages/services/src/session/claude-native/claudeNativeSessionHeadParser.ts:12-39,41-65`；`.../claudeNativeSessionImportParser.ts:17-44,46-70` | R3 | `toTimestampMs`、`readEntryTimestamp` 两对实现同体 | 中：时间解析分支重复 |
| `packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts:3205-3225,3483-3509,3683-3702,4604-4628,4863-4885,4956-4996,5248-5269,5441-5463`；`packages/ui/src/lib/zcodeSessionProjection.ts:678-698,1497-1523,767-786,2417-2441,2716-2738,2833-2873,3119-3140,3382-3404` | R3 | 8 组会话投影辅助函数在服务端适配器与 UI 投影间同体（含 `insertGoalVerificationTimelineMessages`、`askUserQuestionInputToElicitationQuestions` 等） | 高：跨包投影语义有漂移风险；只登记 |
| `packages/ui/src/chat-input-toolbar/RollingToolbarLabel.tsx:10-38`；`packages/ui/src/components/ui/flip-metric-value.tsx:10-38`；`packages/ui/src/components/ui/smooth-metric-value.tsx:87-115`；`packages/ui/src/ToolCallBlocks/QueuedSummaryContent.tsx:51-79`；`packages/ui/src/v4/ConversationTurnNavigator.tsx:34` | R3 | `usePrefersReducedMotion` 至少 5 份重复实现 | 低/中：可收敛为公共 hook，但本轮不改 |
| `packages/ui/src/command-center/CommandCenterDialog.tsx:130-149`；`packages/ui/src/TaskSearchDialog.tsx:62-81` | R3 | `getUniqueTaskSearchSnippets` 两处同体 | 低：搜索片段去重规则重复 |
| `packages/ui/src/settings/CommandForm.tsx:22-48`；`packages/ui/src/settings/McpServerForm.tsx:56-82` | R3 | `CommandScopeMenu` 与 `McpScopeMenu` 同体（命名不同） | 低：表单作用域菜单重复 |
| `packages/shared/src/channels.ts:530`；`packages/shared/src/test-ids.ts:886` | R3/R5 | 两个 `@deprecated` 常量仅为旧客户端/外部旧测试兼容保留（`ZCODE_RPC_CLIENT_MODE_HEADER`、`TID_V4_SUBAGENT_OPEN_SPLIT`） | 低：公共导出兼容项，不应按死码直接删除 |
| `packages/shared/src/zcode-protocol-legacy-types.ts:1-553`；`packages/shared/src/index.ts:97` | R5/R7 | legacy 类型模块仍 553 行，源码 17 处引用并由 shared 入口再导出 | 中：仍是有生命力的兼容面，不能视为死文件 |
| `docs/reports/spec-implementation-review.md`（多处反引号路径） | R7 | 20 处路径 token 缺少仓库根前缀（如 `terminal-attachment/controller.ts:280-305`），与同段完整路径并存 | 低：引用不歧义性下降；未改其他报告 |
| `packages/web/src/session-attach/index.ts:31-32`；`packages/web/src/session-attach/contract.ts:10` | R5 | 旧 `/remote` 路径或 `remote` 查询参数被显式判为 `retiredRemoteUrl` | 已收口（静态）：无旧入口回退 |
| `packages/shared/src/plugin-store-visibility.ts:3-6` | R5 | `restore-legacy-sessions` 被列为退役插件 ID 并在商店可见性过滤 | 已收口（静态）：旧插件不回显 |
| `docs/design/loading-icons.md:13`；源码检索 `Loader2`/`LoaderIcon`/`LoaderCircleIcon` | R5 | 旧 Lucide 加载图标名在 `packages/ui/src`、`packages/services/src`、CLI 包 `src` 中 0 处引用 | 已收口（静态） |
| `docs/testing/conversation-session-automatic-e2e-ci.md:34-42` | R5 | 旧 E2E job 名映射集中保留在文档表，供历史运行 `job_id` 追溯 | 保留项（有意）：非活跃旧称 |
| `packages/ui/src/lib/toolIdentity.ts:178-200,333-338`；`docs/testing/conversation-session-e2e-coverage-matrix.md:351` | R5 | 旧 `snake_case` 工具名历史会话通过 `resolveLegacyKindFamily` 匹配展示族，未注册为当前工具别名 | 保留项（兼容历史会话）；不作为当前协议入口 |
| `packages/services/src/bots/botsService.ts:769-10349`（文件 10,350 行） | R4 | 单个 `createBotsService` 跨度 9,581 行，内含多个超大 handler（如 `:9104-10263`、`:5182-6328`） | 高：全仓最大超长函数 |
| `packages/ui/src/v4/SessionPane.tsx:528-5263`；文件 5,264 行 | R4 | `SessionPane` 组件跨度 4,736 行 | 高：渲染与交互逻辑高度集中 |
| `packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts:241-2987`；文件 5,539 行 | R4 | `createZCodeTaskServiceAdapter` 跨度 2,747 行 | 高：与 UI 投影存在上文 8 组重复 |
| `packages/ui/src/v4/ConversationComposer.tsx:559-3063`；`packages/ui/src/remote-connection-flow/index.ts:101-2419` | R4 | 多个 React hook/组件超过 2,000 行 | 高：拆分成本与回归面大 |
| `packages/services/src/node.ts:1397-2681`（文件 2,975 行） | R4 | `assembleLocalServices` 跨度 1,285 行 | 高：组合根超长，牵动多服务接线 |
| 超长文件统计（无单行证据，脚本结果） | R4 | 6,029 个生产 TS/JS 文件中 >800 行 161 个；全量含测试/locale/vendor/bundled 副本 9,209 个中 >800 行 363 个 | 中/高：长期维护成本 |
| 超长函数统计（无单行证据，AST 结果） | R4 | 5,525 个生产 `.ts/.tsx` 中 >120 行函数节点 1,150 个；顶层声明/对象方法/顶层箭头 959 个 | 高：复杂函数普遍 |
| `packages/ui/src/logger.ts:34-37`；`packages/ui/src/terminal/sidePaneTerminalSessionRegistry.ts:135` | R6 | UI 日志统一走 `logger.ts`，`packages/ui/src` 源码除 logger 外 0 处直接 console；另有注释说明不得绕过 logger | 已收口（静态） |
| `packages/desktop/src/renderer/src/plugin-sandbox/aliasRuntime.ts:158`；`packages/desktop/src/renderer/src/plugin-sandbox/main.ts:35,50,71` | R6 | 插件沙箱渲染入口仍有 4 处直接 `console.warn` | 低：沙箱独立上下文，待确认是否需接入统一日志 |
| `packages/services/src/model-provider/providerFacadeServices.ts:280` | R6 | 服务层一处 `warn` 直接 `console.warn` | 低：与 `createServiceLogger` 约定不一致的候选 |
| `packages/shared/src/node.ts:15`；`packages/desktop/src/main/desktopOAuthDeepLink.ts:73`；`apps/zcode-cli/packages/core/src/agent/session-history-hydrator.ts:131-134` | R6/R7 | 源内 3 处待办注释（根迁移、i18n 收敛、静默提醒时间）均附有范围/取舍说明 | 低/中：未闭环的技术债，不影响当前静态检查 |
| `docs/agents/instruction-maintenance.md:75` | R7 | 链接 `../../.agents/skills/zcode-mr/SKILL.md` 目标不存在（`.agents/skills/zcode-mr` 缺失） | 中：指令维护文档引用失效 |
| `docs/architecture/r3-source-server-remote-open-issues.md:88-90,311` | R7 | 引用缺失的 `.gitlab/ci/30-build.yml`、`.gitlab/ci/50-release.yml`、`scripts/validate-release-artifacts.mjs` 及临时 `.e2e-artifacts` 报告 | 中：文档证据链失效 |
| `docs/side-pane-terminal-session-keepalive.md:3` | R7 | 相对前缀错误：`../ui/side-pane-terminal-tabs.md` 实际应为 `ui/side-pane-terminal-tabs.md`（目标文件 `docs/ui/side-pane-terminal-tabs.md` 存在） | 低：可修链接前缀 |
| `docs/remote/README.md:37,60` | R7 | 引用缺失的 `wsl-provider-runtime-headers.md` 与 `../../harness/remote/README.md` | 中：远端文档导航失效 |
| `docs/git/checkpoint-service-foundation.md:83,334` | R7 | 两处引用已不存在的 `packages/services/test/gitCheckpointService.test.ts` | 中：实现与测试引用漂移 |
| `docs/bigmodel-coding-plan-subscription.md:48`；`docs/builtin-provider-maintenance/configuration.md:38` | R7 | 引用缺失的 fixture JSON 与 `scripts/sync-test-builtin-provider-config.mjs` | 中：验证夹具/脚本引用失效 |
| `docs/coding-plan/overseas-credits-pack-prototype.md:129-130`；`docs/document-skills-plugin.md:16,61,68` | R7 | 引用缺失的 `StatusCards.tsx`、`ConversationQuotaBanner.tsx` 与预装工具文档 | 低/中：原型/说明文档过期 |
| `docs/testing/conversation-session-e2e-coverage-matrix.md:1600,1627,7748-7828`；`docs/testing/e2e-business-scenarios.md:119-222` | R7 | 多个覆盖矩阵引用已不存在的 e2e 测试文件或目录 | 中：覆盖矩阵与真实用例集不同步 |
| `docs/subagent-runtime-refresh.md:190,214,250,258,263` | R7 | 引用未保留的 `.e2e-artifacts/.../README.md` 临时验证产物 | 低：临时证据不可复现 |
| `docs/ui/shared-image-preview-dialog.md:252` | R7 | 引用缺失图片 `./images/小桥流水人家.jpg`（`docs/ui/images` 不存在） | 低：截图资产缺失 |
| `docs/testing/conversation-session-automatic-e2e-ci.md:34-42`；`docs/testing/conversation-session-e2e-coverage-matrix.md:351` | R7 | 历史改名/历史工具名说明保留明确时间点，属于有意历史引用 | 保留项 |

## R3 重复与死码详述

- **重复代码**：对生产 `.ts/.tsx` 中函数体做空白归一化哈希，命中 17 组 ≥20 行且 >400 字符的同体函数（完整列表见上表与 `scripts` 结果口径）。典型为 `levenshteinDistance` 两份、`publishRetryScheduledStatus` 两份、`createTarHeader` 两份、Claude 原生会话解析时间函数两对、UI 与服务投影 8 组、`usePrefersReducedMotion` 多份、搜索片段去重 2 份、作用域菜单 2 份。
- **重复文件**：全仓 ≥2KB 的代码/文档文件按 SHA-256 比对共 329 组同文，其中 305 组包含 `packages/desktop/bundled-agents/` 打包副本（发布产物复制，非源码死码）；非 bundled 共 24 组，其中 23 组是 `.agents/skills` 技能文档副本，1 组是 4 个内置插件 `scripts/README.md` 同文。
- **死码/遗留候选**：`@deprecated` 常量 2 处（`packages/shared/src/channels.ts:530`、`packages/shared/src/test-ids.ts:886`）与 legacy 类型模块 1 个（`packages/shared/src/zcode-protocol-legacy-types.ts`，553 行、17 处源码引用）仍被公共入口或兼容路径使用，不能依据静态引用直接删除；`packages/shared/src/index.ts:97` 继续再导出。未运行 `knip`，其他未使用导出未穷尽核实。

## R4 超长文件与超长函数详述

### 阈值统计

| 统计口径 | 文件数 | >800 行 / >120 行 |
| --- | ---: | ---: |
| 全量源码/样式/脚本（含测试、locale、vendor、bundled 副本） | 9,209 | >800 行：363 |
| 生产 TS/JS（排除测试、e2e、locale、vendor、bundled-agents 副本） | 6,029 | >800 行：161 |
| 生产 `.ts/.tsx` AST 扫描（排除测试/e2e/locale/.agents/docs/vendor/bundled） | 5,525 | >120 行函数节点：1,150（顶层 959） |

### 典型超长文件（相对路径:行数）

- `packages/services/src/bots/botsService.ts:10350`
- `packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts:5539`
- `packages/ui/src/v4/SessionPane.tsx:5264`
- `packages/desktop/src/main/browserView/browserGuestManager.ts:4891`
- `packages/desktop/src/host/index.ts:4856`
- `packages/shared/src/zcode-protocol/index.ts:4751`
- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server-operations.ts:4740`
- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts:4269`
- `packages/ui/src/lib/zcodeSessionProjection.ts:3575`
- `apps/zcode-cli/packages/adapters/src/mcp/index.ts:3048`
- `apps/zcode-cli/packages/adapters/src/plugins/marketplace.ts:3011`
- `packages/services/src/node.ts:2975`

### 典型超长函数（相对路径:行范围 / 跨度）

- `packages/services/src/bots/botsService.ts:769-10349` `createBotsService`（9,581 行）
- `packages/ui/src/v4/SessionPane.tsx:528-5263` `SessionPane`（4,736 行）
- `packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts:241-2987` `createZCodeTaskServiceAdapter`（2,747 行）
- `packages/ui/src/v4/ConversationComposer.tsx:559-3063` `ConversationComposerImpl`（2,505 行）
- `packages/ui/src/remote-connection-flow/index.ts:101-2419` `useRemoteConnectionFlow`（2,319 行）
- `packages/ui/src/hooks/useAppPanels.ts:214-2197` `useAppPanels`（1,984 行）
- `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/v4-bridge.ts:799-2560` `createConversationV4Gateway`（1,762 行）
- `packages/desktop/src/host/windowRemoteConnectionRegistry.ts:237-1973` `createWindowRemoteConnectionRegistry`（1,737 行）
- `packages/services/src/node.ts:1397-2681` `assembleLocalServices`（1,285 行）

## R5 旧称详述

- **已退役并有拦截**：旧 `/remote` 接入路径及 `remote` query 由 `packages/web/src/session-attach/index.ts:31-32` 判为 `retiredRemoteUrl`；`restore-legacy-sessions` 由 `packages/shared/src/plugin-store-visibility.ts:3-6` 作为退役插件 ID 过滤。
- **已清除**：旧加载图标名 `Loader2`、`LoaderIcon`、`Loader2Icon`、`LoaderCircleIcon` 在源码中 0 命中，与 `docs/design/loading-icons.md:13` 验收一致；旧模型名 `kimi-k3-256k` 在 `packages/`、`apps/` 源码中无注册引用，符合 `docs/superpowers/specs/2026-07-17-kimi-k3-model-adapter-design.md:11,47`。
- **有意保留**：E2E 旧 job 名映射保留在 `docs/testing/conversation-session-automatic-e2e-ci.md:34-42`；历史会话 `snake_case` 工具展示匹配保留在 `packages/ui/src/lib/toolIdentity.ts:178-200,333-338`，不注册为当前工具别名。
- **仍存兼容面**：`packages/shared/src/zcode-protocol-legacy-types.ts`（553 行）仍被 17 处源码引用；两个 `@deprecated` 常量继续为旧客户端/旧测试保留。

## R6 文案/日志/注释详述

- **日志**：`packages/ui/src/logger.ts:34-37` 是 UI console 的唯一封装出口；对 `packages/ui/src`（排除 `logger.ts`）检索直接 `console.log/warn/error/info/debug` 为 0 处。生产源码（`src` 目录，排除测试、logger、vendor、bundled）直接 console 共 53 处，按目录分布：`packages/server/src` 34、`apps/zcode-cli/packages` 5、`apps/zcode-cli/tools` 5、`packages/desktop/src` 4、`packages/stream-animate/src` 2、`packages/zcode-server-cli/src` 2、`packages/services/src` 1。
- **典型需关注项**：`packages/services/src/model-provider/providerFacadeServices.ts:280` 直接 `console.warn`；`packages/desktop/src/renderer/src/plugin-sandbox/aliasRuntime.ts:158` 与 `packages/desktop/src/renderer/src/plugin-sandbox/main.ts:35,50,71` 共 4 处沙箱 console.warn。其余多为 server/CLI 入口或启动日志，未见 UI 违规直接调用。
- **文案/注释**：`node scripts/check-stale-doc-phrases.mjs` 检查 2,386 个文件未发现陈旧文档短语。源内待办标记 3 处：`packages/shared/src/node.ts:15`（根迁移）、`packages/desktop/src/main/desktopOAuthDeepLink.ts:73`（Locale 收敛）、`apps/zcode-cli/packages/core/src/agent/session-history-hydrator.ts:131-134`（静默提醒时间）。

## R7 状态与引用详述

- **Markdown 相对链接静态扫描**：`docs/` 下 2,272 个 Markdown 文件共 5,458 个相对链接，失效 377 个；排除历史目录（`analysis`、`issues`、`superpowers`、`working-memory`、`webdriverio`、`archive`）后活跃文档失效 104 个，其中 vendored `docs/electron` 17 个、示例/伪协议链接（`plugin://`、`url`、`local.svg` 等）20 个、真实失效或相对前缀错误 67 个。
- **高置信真实失效示例**：`docs/agents/instruction-maintenance.md:75`、`docs/architecture/r3-source-server-remote-open-issues.md:88-90,311`、`docs/remote/README.md:37,60`、`docs/git/checkpoint-service-foundation.md:83,334`、`docs/testing/e2e-business-scenarios.md:119-222`、`docs/testing/conversation-session-e2e-coverage-matrix.md:1600,1627,7748-7828`。其中 `docs/side-pane-terminal-session-keepalive.md:3` 是相对前缀写错（目标 `docs/ui/side-pane-terminal-tabs.md` 实际存在）。
- **报告间引用一致性**：`docs/reports/spec-implementation-review.md` 中 152 个带目录的路径引用有 20 个只是缩短写法（如 `terminal-attachment/controller.ts:280-305`），不是文件缺失，但缺少仓库根前缀会降低可追溯性；本报告未修改该文件。
- **状态所有者/协议引用**：本轮未改动状态字段、协议命令或公共导出签名；`check-package-exports.mjs` 对 53 个包检查全部可解析，`check-doc-scripts.mjs` 检查 1,740 份文档未发现阻断引用。

## 本轮已收口（静态核实）

1. 旧加载图标名已在源码清除（0 引用），回归到 `LoaderCircle`。
2. 旧 `/remote` 入口被显式拒绝为 `retiredRemoteUrl`；`restore-legacy-sessions` 被商店可见性过滤。
3. UI 直接 console 违规为 0（统一经 `packages/ui/src/logger.ts`）。
4. 架构检查在变更集上 0 违规；包导出 53/53 可解析；文档脚本引用 1,740 份无阻断；陈旧文档短语 2,386 个文件 0 命中；`git diff --check` 干净。
5. 旧 E2E job 名和旧工具展示匹配仅作为历史追溯/历史会话兼容保留，未发现活跃协议别名入口。

## 残留风险与未验证

- **未运行验证**：本轮未运行任何测试、构建、类型检查、lint、knip 或全量 Verify；以上 R3–R7 结论均为静态文本/AST/sha 启发式检查，不能替代运行时回归与 GUI/远程场景验收。
- **超长文件/函数**：161 个 >800 行文件、959 个顶层超长函数属于结构性技术债，牵涉状态所有者、协议和多端行为，本轮明确不拆分；后续拆分需单独规格、调用链图和回归门禁。
- **重复实现漂移**：17 组重复函数体中，服务端适配器与 UI 投影重复的 8 组共享会话协议数据形状，任一投影修复漏改另一侧会产生跨端不一致；`usePrefersReducedMotion` 多份副本亦可能产生交互差异。
- **兼容遗留**：legacy 类型模块、两个 `@deprecated` 常量仍需按其兼容期管理；未运行 `knip` 不能确认其他导出是否已死。
- **文档引用漂移**：活跃文档 67 个真实失效/错误前缀链接、全 docs 377 个失效链接（含历史分析、问题记录与覆盖矩阵），本报告只登记不批量改文档，避免超出写域。
- **源内待办**：3 处待办注释指向的根迁移、Locale 收敛、静默提醒时间问题仍未在当前 HEAD 闭环，需对应领域后续处理。

## 静态验证命令与真实输出摘要

| 命令 | 输出摘要 |
| --- | --- |
| `node scripts/architecture/architecture-check.mjs check --changed` | `architecture: OK`；`violations: 0`；`new: 0` |
| `node scripts/check-package-exports.mjs` | `✓ package exports 全部可解析（检查 53 个包）` |
| `node scripts/check-doc-scripts.mjs` | `✓ 已检查 1740 份文档的脚本引用，未发现阻断项。`（另有 71 处非阻断裸脚本名提示） |
| `node scripts/check-stale-doc-phrases.mjs` | `No stale doc phrases in 2386 files.` |
| `git diff --check` | 退出码 0，无空白/冲突标记输出 |

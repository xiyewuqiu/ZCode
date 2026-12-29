# 架构审计报告（Wave 5 v2，基线 62c23e83）

**基线：`wave5/wave4-baseline` / `62c23e83`（2026-12-29）。** 本报告只核查当前检出的
`architecture-policy.yaml`、`scripts/architecture`、managed 模块边界与分层、依赖方向、模块文档、
例外清单，以及 R1 第二业务权威、R2 依赖越层、R4 错层/超长文件与函数；只修改本报告，不改源码、
策略、规格、其他报告或 `HANDOFF.md`，未做 Git 写入。

## 判定口径

- **已核实（静态）**：以当前 HEAD 的源码/策略/脚本/文档行号为准，可由文件内容或白名单静态脚本复核。
  静态结论不代表运行时行为已验证。
- **辅助统计**：文件行数按 `wc -l`；函数长度用去注释/字符串后的花括号配对启发式统计（非 TypeScript
  AST）；例外生效性按当前 `managedOnly: true` 语义推导。这些只作审计线索，不等于检查器全量输出。
- **未验证**：未运行测试、构建、类型检查、lint、knip、freshness、全量 `architecture:check`
  （不带 `--changed`）或 CI `Verify`；未做运行时权威写入追踪。行号均从 1 起，路径相对仓库根目录。

## 1. 发现清单（相对路径:行 → R号 → 发现 → 风险）

| 位置 | R号 | 发现 | 风险 / 优先级 |
| --- | --- | --- | --- |
| `apps/zcode-cli/packages/bootstrap/src/session-lifecycle/contract.ts:10-36`；`architecture-policy.yaml:2130` | R4 / R2 | 契约含 13 个公开方法（`SessionLifecycle` 4 + `SessionLifecycleHost` 9），超过 `maxPublicMethods: 12`，无对应 exception；`.architecture-baseline.json:1-4` 为空，`--changed` 在干净工作树只报 global 项（`scripts/architecture/index.mjs:328-332`），该项被隐藏 | 潜在阻断违规；P1 |
| `scripts/architecture/policy.mjs:138-142`；`scripts/architecture/index.mjs:64-73`；`apps/zcode-cli/packages/bootstrap/src/cli-session-control/module.ts:1,99`、`apps/zcode-cli/packages/core/src/runtime/session-fork-commit/module.ts:1`、`apps/zcode-cli/packages/bootstrap/src/plugin-startup-budget/module.ts:1`、`packages/shared/src/credential-security/module.ts:1`、`apps/zcode-cli/packages/core/src/tool/session-control/module.ts:1-5,3`、`apps/zcode-cli/packages/bootstrap/src/session-control/module.ts:1-5,3` | R4 / R7 | 6 个 managed 模块的 `module.ts` 不是带 `requires` 的清单：3 个是运行实现（795/411/88 行）、1 个是重导出桶、2 个清单对象缺 `requires`；`manifestRequires` 返回 null 后 `manifest-policy-mismatch` 静默跳过 | 模块声明与策略可能漂移；`cli-session-control` 的 795 行实现紧贴 800 行上限；P1 |
| `scripts/architecture/index.mjs:137`；`architecture-policy.yaml:2133`；`packages/services/src/bots/botsService.ts:25`、`packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts:2` | R2 / R4 | `managedOnly: true` 在文件级规则前直接跳过 16 个 unmanaged 模块；未受管目录有 296 个 >800 行源文件、255 条 lint disable，门禁不检查（如 `botsService.ts` 10349 行、`zcodeTaskIndexSyncer.ts` 2019 行） | 存量跨层/超长结构债对门禁不可见；P1 |
| `scripts/architecture/index.mjs:272-285`；`architecture-policy.yaml:153-155`；`packages/desktop/src/app-control-navigation/contract.ts:1`；`packages/services/src/context/contextServiceEngines.ts:26` | R2 | `deep-import` 只在目标模块有 `publicEntrypoints` 且源文件受管时执行；15/16 个 unmanaged 模块没有入口清单，managed 文件直接引用 `@zcode/services/node`、`@zcode/shared/node` 不会被判深导入 | 跨模块实现耦合不被拦截；P2 |
| `scripts/architecture/policy.mjs:183-189`；`packages/model-option-map/src/index.ts:1`、`packages/zcode-cua/index.js:1`、`packages/services/src/node-bootstrap/cuaLocalRuntime.ts:2`、`packages/services/src/zcode-agent/zcodeAgentServiceInternals.ts:63` | R2 | `discoverFiles` 只遍历策略 roots；`packages/model-option-map/src`（8 个文件）与 `packages/zcode-cua`（27 个生产文件）等未登记目录不在 `knownFiles`，从 managed 模块导入它们时边解析为空 | 依赖图漏边，模块依赖/深导入/环检查对其失明；P2 |
| `scripts/architecture/index.mjs:194-238`；`architecture-policy.yaml:17-27,181-188,507-519,521-533,599-615,1753-1773`；`packages/session-control/src/contract.ts:1`、`packages/services/src/gen-ui/index.ts:1`、`packages/ui/src/plugin-ui/PluginUiToolCallBlock.tsx:1` | R2 / R4 | 1635 个 managed 源文件中有 32 个未落入任何 layer（6 个模块）；`layer-direction`/`domain-io`/`ui-implementation-import` 对无层文件不生效；`gen-ui-service` 声明 `domain: domain` 但目录不存在，`session-control` 的 `contract: contract` 指向目录而非 `contract.ts` | 分层规则覆盖率缺口；P2 |
| `architecture-policy.yaml:2177,2182,2252,2384,2446,2450,2454,2718` | R7 / R4 | 125 条例外中有 6 条在当前策略下已失效或过期无效：2 条 unmanaged-new-file 指向 managed 模块内文件；2 条 max-file-lines 目标已缩至 800 行以下；2 条 max-file-lines/disable-count 落在 unmanaged 模块、规则被 `managedOnly` 跳过 | 例外清单噪音，后门风险；P1 |
| `architecture-policy.yaml:2143-2870` | R7 | 例外总数 125：`unmanaged-new-file` 118、`max-file-lines` 5、`disable-count` 2；10 条带 `expires: 2027-06-30`，115 条无过期日；0 条已过期；272 条 path 条目中 270 条具体路径均存在，另有 2 条目录 glob 例外 | 与 `docs/architecture/architecture-governance.md:48-49` 的 115+10 口径一致；无指向已删文件的例外；P3 |
| `architecture-policy.yaml:1384,1394,1512,1523,1534,2003` | R7 | 6 个 managed 模块缺 `owner`：`local-ttft-contract`、`local-ttft-cli`、`protocol-session-data`、`cli-session-data-files`、`cli-session-data`、`git-review-ui` | 阅读包输出 `owner: unassigned`，责任归属不清；P2 |
| `packages/ui/src/remote-connection-flow/index.ts:101-2419`；`apps/zcode-cli/packages/adapters/src/storage/session-store/schema/definition.ts:1-902` | R4 | managed 模块仅 2 个 >800 行文件，均在例外内（`architecture-policy.yaml:2446,2186`）；按启发式统计 225 个 managed 文件的 230 个函数超过 120 行（最长为 `useRemoteConnectionFlow` 约 2319 行） | 超长以状态机/单控制器为主，按治理文档不应机械拆分；P2 跟踪 |
| `AGENTS.md:83`；`packages/client/src/remoteServiceAccess.ts:122`、`packages/ui/src/LexicalChatInput.tsx:1733`、`packages/ui/src/app-shell/useWorkspaceSessionReload.ts:201`、`packages/ui/src/hooks/useTaskNotifications.ts:100` | R1 / R3 | 生产代码有 61 处手写 workspaceKey 回退（57 文件）：53 处带 `trim()`、8 处不带；统一规则要求 `workspaceIdentity?.trim() || workspacePath`，共享 helper 已存在（`packages/shared/src/task-realtime-core.ts:77-82`、`packages/shared/src/session-resident/index.ts:523-528`） | 不构成已确认第二权威，但重复口径可能分叉；P2 |
| `packages/services/src/node.ts:1521-1522`、`packages/services/src/zcode-agent/zcodeAgentServiceState.ts:104`、`packages/services/src/project-storage/project-repository.ts:216,443,602`、`packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts:36` | R1 | 同一进程存在共享 `TaskIndexRepo` 与 automation 专用 `TaskIndexRepo` 两条 `tasks.sqlite` 连接，project-storage 与 session 存储层都能写 `tasks` 表；文档把 CLI 定为会话事实权威（`packages/services/src/task-facts/CONTRACT.md:3`、`packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts:1426`） | 待评审的 R1 观察项（未确认违反，存储写入由 SQLite 事务串行）；P2 |
| `packages/ui/src/Root.tsx:12`、`packages/ui/src/BotsDialog.tsx:4`；`scripts/architecture/index.mjs:239-256` | R2 | 按规则路径正则粗扫，未受管 `ui` 模块有 199 条导入行命中 `@zcode/services` 等路径；由于 `ui` 是 unmanaged，`ui-implementation-import` 不执行（`module.id === "ui"` 分支在 `index.mjs:137` 已被跳过） | 存量 UI→service 实现边界债未登记；P2 |
| `docs/architecture/architecture-governance.md:48-49,87,131-137`；`architecture-policy.yaml:2121-2123` | R7 | 文档声明的 115+10 例外口径、`--changed` 作用域、800 行规则与当前策略/脚本一致；`architecture.md` 已标为历史背景，当前事实指向总览文档 | 无文档口径冲突；P3 |

## 2. 策略与门禁脚本核查

### 2.1 策略规模与阈值

- 模块：147 个，其中 managed 131 个、unmanaged 16 个（`architecture-policy.yaml:4-2114`）。
  unmanaged 为 `rpc`、`shared`、`provider`、`provider-node`、`services`、`session`、`client`、
  `server`、`zcode-server-cli`、`ui`、`web`、`desktop`、`formal-proof`、`stream-animate`、
  `e2e-report`、`zcode-cli`（对应 `architecture-policy.yaml:131-269`）。
- managed owner 分布：conversation 35、agent 25、plugin 18、desktop 14、remote 8、runtime 5、cli 4、
  persistence 3、browser 2、settings 2，其余 9 个单人 owner，另有 6 个缺失（见发现清单）。
- 全局阈值：`newFilesEnforcedSince: 2026-09-10`、`maxFileLines: 800`、`maxContractLines: 300`、
  `maxPublicMethods: 12`、`forbidCycles: true`、`forbidDeepImports: true`、`managedOnly: true`
  （`architecture-policy.yaml:2116-2134`）。
- 规则实现核对：`scripts/architecture/index.mjs:47-60`（`expired-exception`）、`:62-119`
  （`missing-module-artifact`、`manifest-policy-mismatch`）、`:139-193`（`max-file-lines`、
  `max-contract-lines`、`disable-count`、`max-public-methods`）、`:194-256`（`domain-io`、
  `layer-direction`、`ui-implementation-import`）、`:258-285`（`module-dependency`、`deep-import`）、
  `scripts/architecture/violations.mjs:39-113`（`cycle`、`unmanaged-new-file`）、
  `scripts/architecture/index.mjs:301-306`（浏览器运行时泄漏与全局检查）均有对应实现。
- 另有独立边界检查 `scripts/architecture/session-control-boundary.mjs:6,33-131`（由 `package.json:61`
  的 lint 入口调用，不在 `architecture-check` 内）；本轮未运行该脚本。

### 2.2 门禁机制缺口（与具体发现分离）

1. **`--changed` 作用域**：只有 `global` 违规与变更闭包内文件会进入 `scoped`（`scripts/architecture/index.mjs:310-332`），
   且 CI/verify 入口执行的是 `architecture:check -- --changed`（`package.json:31`、`.github/workflows/verify.yml:141`）。
   未变更文件的非全局违规只能靠全量 `architecture:report` 或人工复核发现，`.architecture-baseline.json:1-4` 当前为空。
2. **清单校验静默跳过**：`manifestRequires` 用正则匹配 `requires: [...]`，匹配不到返回 null（`scripts/architecture/policy.mjs:138-142`）；
   调用方仅在非 null 时比较（`scripts/architecture/index.mjs:64-73`），也不校验 `module.ts` 的 `id`/`publicEntrypoints` 形状。
3. **未受管模块跳过**：`if (policy.global.managedOnly && !module.managed) continue;`（`scripts/architecture/index.mjs:137`）
   发生在行数、契约、disable、公开方法、domain-io、层方向和模块依赖检查之前；循环依赖遍历也会在目标 unmanaged 时剪枝
   （`scripts/architecture/violations.mjs:47`），因此未受管模块内部的环不会被报告。
4. **深导入只覆盖有入口清单的目标**：`targetModule.publicEntrypoints.length > 0`（`scripts/architecture/index.mjs:272`）
   且只对受管源文件执行；16 个 unmanaged 模块中仅 `session` 声明了 4 个公开入口（`architecture-policy.yaml:165-180`）。
5. **未登记目录不入图**：`discoverFiles` 只遍历模块 roots（`scripts/architecture/policy.mjs:183-189`）；
   `knownFiles` 之外的路径无法解析（`scripts/architecture/resolver.mjs:145-160`）。当前工作树有 1691 个源文件不在任何
   策略 root 内，其中绝大多数是测试/打包产物/配置；生产类 40 个，主要是 `packages/model-option-map/src`（8）、
   `packages/zcode-cua` 占位包（27）及少量构建脚本/配置。
6. **分层映射不完整**：`layerForFile` 只做“根目录 + 层目录”前缀匹配（`scripts/architecture/policy.mjs:115-126`），
   目录式配置无法覆盖根级 `contract.ts`/`index.ts`/`host.ts`，也不校验配置的层目录是否存在；实测 6 个 managed 模块共
   32 个源文件未分层（明细见下）。

## 3. Managed 模块边界、分层与模块文档

- **根与入口**：131 个 managed 模块的 roots、4 件套（`module.ts`、`contract.ts`、`contract.example.ts`、`CONTRACT.md`）
  与全部 `publicEntrypoints` 在当前工作树均存在；无缺失根/入口。`module.ts` 的 `id` 与策略一致（125 个可解析清单 0 漂移）。
- **清单异常（6 个）**：
  - 实现代码占用 `module.ts`：`apps/zcode-cli/packages/bootstrap/src/cli-session-control/module.ts`
    （795 行，`createCliSessionControlRuntime` 定义于 `:99-795`）、`apps/zcode-cli/packages/core/src/runtime/session-fork-commit/module.ts`（411 行）、
    `apps/zcode-cli/packages/bootstrap/src/plugin-startup-budget/module.ts`（88 行）。
  - 重导出桶：`packages/shared/src/credential-security/module.ts:1-37`。
  - 清单对象缺 `requires`：`apps/zcode-cli/packages/core/src/tool/session-control/module.ts:1-5`、
    `apps/zcode-cli/packages/bootstrap/src/session-control/module.ts:1-5`（`policy.mjs:138-142` 因此不校验其依赖声明）。
- **分层覆盖（32 个未分层文件）**：
  | 模块 | 未分层数 / 总数 | 例子 | 配置问题 |
  | --- | ---: | --- | --- |
  | `session-control` | 6 / 17 | `packages/session-control/src/contract.ts:1`、`packages/session-control/src/testing/index.ts:1`、`packages/session-control/vitest.config.ts:1` | `architecture-policy.yaml:26` 的 `contract: contract` 指向目录，根级 `contract*.ts` 无层 |
  | `storage` | 3 / 14 | `packages/services/src/storage/contract.ts:1`、`module.ts:1` | 根级 3 件套不在 `domain/app/adapters` 目录内（`architecture-policy.yaml:186`） |
  | `gen-ui-service` | 5 / 9 | `packages/services/src/gen-ui/index.ts:1`、`contract.ts:1`、`node.ts:1` | 声明 `domain: domain` 但该目录不存在（`architecture-policy.yaml:517`） |
  | `gen-ui` | 5 / 14 | `packages/ui/src/gen-ui/host.ts:1`、`index.ts:1`、`contract.ts:1` | 根级入口未纳入 4 层（`architecture-policy.yaml:531`） |
  | `plugin-ui` | 9 / 72 | `packages/ui/src/plugin-ui/PluginUiToolCallBlock.tsx:1`、`PluginUiSidePane.tsx:1`、`hostPrimitives.ts:1` | 根级 UI 组件与 `sidePane/` 未分层（`architecture-policy.yaml:609-614`） |
  | `extension-slots` | 4 / 31 | `packages/ui/src/extension-slots/index.ts:1`、`contract.ts:1`、`module.ts:1` | 根级入口未分层（`architecture-policy.yaml:1768-1773`） |
- **模块文档**：131/131 个 managed 模块有 `CONTRACT.md`，无缺失；3-6 行的极短文档 5 个：
  `packages/desktop/src/host/bot-remote-workspace/CONTRACT.md:1-6`、
  `apps/zcode-cli/packages/bootstrap/src/runtime-subagents/CONTRACT.md:1-5`、
  `apps/zcode-cli/packages/adapters/src/plugins/discovery/CONTRACT.md:1-3`、
  `apps/zcode-cli/packages/bootstrap/src/plugin-discovery/CONTRACT.md:1-5`、
  `packages/shared/src/local-ttft/CONTRACT.md:1-5`；没有超过 300 行的 `contract.ts`（最长
  `packages/shared/src/mcp-apps/contract.ts:1-298`）。

## 4. 依赖方向（R2）

- 对 1635 个 managed 源文件做静态导入解析（相对路径、`#src/*`、`@/*`、workspace 包名与 exports 回映 `dist→src`）：
  - `module-dependency`：0 处（所有跨模块引用目标均在 `requires` 内）。
  - `deep-import`：0 处（受管目标模块的公开入口匹配通过）。
  - `layer-direction`：0 处；`domain-io`：0 处；`ui-implementation-import`：0 处。
  - 未解析说明符 10 个：3 个 JSON 测试夹具、2 个 SVG/CSS 资源，以及 `@zcode/model-option-map`、`@zcode/zcode-cua/*`
    等未入图路径和 2 个本地脚本相对路径；其中第 3 节列出的未登记包可能导致真实边缺失。
- 模块级 `requires` 图无环；跨模块依赖均指向已声明模块（228 条 managed→unmanaged requires 边，目标均在 147 个模块 id 内）。
- 残余风险：上述静态扫描不能替代全量门禁；未受管模块之间的依赖/环未检查，未登记目录不入图，且 `--changed` 隐藏未触及文件的
  非全局违规（见 2.2）。

## 5. R4 错层 / 超长文件与函数

- **Managed 超长文件**：仅 2 个超过 800 行，均有例外（`architecture-policy.yaml:2446,2186`）：
  `packages/ui/src/remote-connection-flow/index.ts`（2419 行）、
  `apps/zcode-cli/packages/adapters/src/storage/session-store/schema/definition.ts`（902 行）；两者例外本身没有 `expires`，
  属长期结构债登记（`docs/architecture/architecture-governance.md:43-60` 的定案口径）。
- **未受管超长文件**：`packages/services`、`packages/ui`、`apps/zcode-cli` 等 unmanaged 模块 roots 内有 296 个 >800 行源文件
  （含测试；另 57 个未登记），其中大量以 `eslint-disable max-lines` 维持单文件状态（`packages/services/src/bots/botsService.ts:25`、
  `packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts:2`、`packages/services/src/node.ts:60`）。
  `packages/ui/src/remote-connection-flow/index.ts` 是 managed 例外覆盖的超长文件，其豁免来自显式 exception 而非 `managedOnly` 跳过。
- **超长函数（启发式）**：225 个 managed 文件共 230 个函数超过 120 行；最突出的是
  `packages/ui/src/remote-connection-flow/index.ts:101-2419`（`useRemoteConnectionFlow`）、
  `packages/ui/src/project-sidebar/grouped/group-item.tsx:53-789`、
  `packages/services/src/zcode-agent/zcodeAgentServiceState.ts:78-796`、
  `apps/zcode-cli/packages/office-runtime/ui/main.tsx:75-789`、
  `packages/desktop/src/host/session-resident/owner-bridge.ts:54-759`、
  `apps/zcode-cli/packages/bootstrap/src/cli-session-control/module.ts:99-795`。
  `.oxlintrc.json:6` 只配置了 `max-lines`（800，跳过空行/注释），未配置函数长度规则，`scripts/architecture` 也无该规则；
  上述数字是启发式线索，不等于 TypeScript AST 精确值，拆分前需按治理文档（`docs/architecture/architecture-governance.md:131-137`）
  以及单控制器/时序约束评审，不能机械拆分。
- **公开方法超限（确认）**：`apps/zcode-cli/packages/bootstrap/src/session-lifecycle/contract.ts:10-36` 的
  `SessionLifecycle`（方法 `:12,14,16,18`）与 `SessionLifecycleHost`（方法 `:23,25,27,28,30,31,33,34,35`）共 13 个公开方法，
  超过 `architecture-policy.yaml:2130` 的 12 上限；策略中 `session-lifecycle` 为 managed（`architecture-policy.yaml:1568-1579`），
  没有 max-public-methods 例外。该违规当前被 `--changed` 作用域隐藏，属于当前 HEAD 的潜在全量阻断项。

## 6. 例外清单（总数与过期项）

- **总数与规则分布**：125 条（`architecture-policy.yaml:2143-2870`）：`unmanaged-new-file` 118 条、
  `max-file-lines` 5 条、`disable-count` 2 条；无重复 id；272 条 path 条目中 270 条具体路径全部存在
  （包含注释中标注已删除的历史条目已清理），2 条目录 glob（`architecture-policy.yaml:2165,2681`）目标目录存在。
- **过期项**：带 `expires` 的 10 条全部为 `2027-06-30`（`architecture-policy.yaml` 全局注释 `:2121-2126` 与文档
  `docs/architecture/architecture-governance.md:48-49` 一致），以 2026-12-29 计 **0 条已过期**；其余 115 条为无过期日的历史结构债。
  `expired-exception` 使用 UTC 日期（`scripts/architecture/index.mjs:46-49`），跨时区运行不影响本日结论。
- **当前策略下无效/已陈旧（6 条）**：
  - `permission-decision-matrix-size`（`architecture-policy.yaml:2177`）：`max-file-lines` 目标
    `apps/zcode-cli/packages/core/src/permission/service.ts`（874 行）属 unmanaged `zcode-cli`，规则在 `index.mjs:137` 被跳过。
  - `context-engine-sqlite-store-size`（`:2182`）：目标 `packages/context-engine/src/sqliteStore.ts` 已缩至 548 行，低于 800。
  - `conversation-selection-comment-model-guidance-edit`（`:2252`）：`unmanaged-new-file` 目标
    `apps/zcode-cli/packages/core/src/runtime/helpers/conversation-quotes.ts` 已归 managed `conversation-quote-context`（`:1114-1116` root），
    受管文件不会触发该规则。
  - `tool-search-schema-key-order-unmanaged-edit`（`:2384`）：`unmanaged-new-file` 目标
    `apps/zcode-cli/packages/contracts/src/tools/tool-search.ts` 已归 managed `tool-discovery`（`:1044-1053`），同上。
  - `gen-ui-tweak-runtime-size`（`:2450`）：目标 `packages/desktop/src/renderer/src/plugin-sandbox/genUiTweakRuntime.js` 490 行，低于 800。
  - `workflow-draft-symlink-index-lines`（`:2718`）：`disable-count` 目标 `apps/zcode-cli/packages/adapters/src/fs/index.ts`
    属 unmanaged `zcode-cli`，规则被跳过。
- 仍生效的示例：`independent-session-schema-declaration-size`（`:2186`，902 行）、
  `remote-connection-flow-existing-size`（`:2446`，2419 行）、`gen-ui-tweak-runtime-lint`（`:2454`，文件内 2 条 disable）。
- 这 6 条建议按 `docs/architecture/architecture-governance.md:48-60` 策略清理（过期/不可达项删除，缩行成功后删条目），不要用无日期条目继续掩盖；
  新增或续期条目应带 `expires`。

## 7. R1 第二业务权威

- **设计单点声明**：`docs/architecture/zcode-code-architecture-overview.md:7-8`（CLI 持 conversation 权威）、`:34-46`
  （Main 不拥有连接/会话/列表状态、Renderer 不维护第二份权威对话、Host 按 workspaceKey 路由）、`:52-62`
  （workspaceKey 口径）；`AGENTS.md:83` 要求身份 key 统一为 `workspaceIdentity?.trim() || workspacePath`。
- **静态核对**：
  - 非测试 `apps/zcode-cli/packages` 源码未发现直接写 `tasks`/`tasksDatabase` 的语句；任务索引写入集中在 services 的
    `TaskIndexRepo`/`ProjectRepository`/syncer（如 `packages/services/src/project-storage/project-repository.ts:216,443,602,706`、
    `packages/services/src/session/taskIndexRepo.ts:484,643,698`），与 `task-facts` 契约“会话事实摄入唯一应用入口”
    （`packages/services/src/task-facts/CONTRACT.md:3`）一致。
  - 队列单一权威：`packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts:1426,1980` 注释与实现均声明 V4 queue item 由 CLI
    拥有、Host 不再保存第二份；`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/CONTRACT.md:3` 声明 CommandInbox
    独占准入、不维护第二份 accepted 队列。
  - UI 读缓存注释声明磁盘/服务端唯一权威：`packages/ui/src/store/savedWorkflowStore.ts:2-3`、
    `packages/ui/src/store/workflowRunSavedStore.ts:7`。
- **风险观察（未确认 R1，仅上报）**：
  1. workspaceKey 规则被大量手写复制：生产代码 61 处回退中 8 处未 `trim()`，如 `packages/client/src/remoteServiceAccess.ts:122`
     （`workspaceIdentity || workspacePath`）、`packages/ui/src/LexicalChatInput.tsx:1733`、`packages/ui/src/app-shell/useWorkspaceSessionReload.ts:201`、
     `packages/ui/src/hooks/useTaskNotifications.ts:100`；与共享 helper（`packages/shared/src/task-realtime-core.ts:77-82`、
     `packages/shared/src/session-resident/index.ts:523-528`）口径不一致，存在“第二份规则实现”的漂移风险。
  2. `tasks.sqlite` 存在多个连接/写入口：共享 `TaskIndexRepo`（`packages/services/src/node.ts:1521-1522`）与 automation 专用实例
     （`packages/services/src/zcode-agent/zcodeAgentServiceState.ts:104`，生命周期收口见 `zcodeAgentServiceLifecycle.ts:404-407`），
     加上 project-storage 的 `tasks` 表写入；虽然契约分配了事实与组织态所有权，静态检查无法证明所有写路径都经过同一应用入口，
     建议架构评审补一条写入路径清单。
- 结论：当前检索范围内 **未确认 P0 第二业务权威**；上述两项为需要评审的 R1 观察项，未做运行时写入追踪。

## 8. 建议优先级

| 优先级 | 建议 | 依据 |
| --- | --- | --- |
| P1 | 处理 `session-lifecycle/contract.ts` 的 13 个公开方法：由 owner 决定缩减契约或登记带 `expires` 的例外，并补一次全量 `architecture:report` 复核所有未触及文件的隐藏违规 | `apps/zcode-cli/packages/bootstrap/src/session-lifecycle/contract.ts:10-36`、`architecture-policy.yaml:2130`、`scripts/architecture/index.mjs:328-332` |
| P1 | 修复/规范 6 个未成清单的 `module.ts`（尤其 795 行的实现文件），并让 `manifest-policy-mismatch` 在缺少 `requires` 时也能报错 | `scripts/architecture/policy.mjs:138-142`、发现清单第 2 行 |
| P1 | 清理 6 条当前无效/陈旧的 exception，并给所有 max-file-lines 临时例外复核 `expires` 与理由 | 第 6 节、`architecture-policy.yaml:2177-2718` |
| P1 | 评估 `managedOnly` 盲区：为高风险的 296 个 unmanaged 超长文件/255 条 disable 建立分批登记或明确例外，至少定时执行一次全量检查 | `scripts/architecture/index.mjs:137`、`:310-332` |
| P2 | 将 `packages/model-option-map`、`packages/zcode-cua` 纳入策略或显式例外，并让未登记包的跨包导入建边可诊断 | `architecture-policy.yaml` 无 `model-option-map` 模块；`packages/services/src/node-bootstrap/cuaLocalRuntime.ts:2` |
| P2 | 补齐 6 个模块的 `owner`；修正 6 个模块的 layer 配置/根级文件分层（32 个未分层文件） | `architecture-policy.yaml:1384,1394,1512,1523,1534,2003`、第 3 节表 |
| P2 | 收敛 workspaceKey 手写回退到共享 helper（先评估 8 处未 `trim()` 的边界行为，只作为行为评审项上报） | `AGENTS.md:83`、第 7 节 |
| P2 | 评审 `tasks.sqlite` 多连接/多存储写入口的权威边界，补写入路径清单 | 第 7 节第 2 点 |
| P3 | 扩充 5 个极短 `CONTRACT.md`；对 230 个 >120 行函数做抽样 AST 复核，按单控制器/时序约束建跟踪清单，不为行数机械拆分 | 第 3、5 节、`docs/architecture/architecture-governance.md:131-137` |
## 9. 静态门禁记录与未验证项

本轮实际执行的命令（均在工作树根目录直接 `node` 调用，未用 `pnpm` 包装，未运行 freshness/测试/构建/类型检查/lint/knip）：

```text
$ node scripts/architecture/architecture-check.mjs check --changed
architecture: OK
base: merge-base upstream origin/wave5/wave4-baseline
violations: 0
baseline: 0
new: 0

$ node scripts/check-package-exports.mjs
✓ package exports 全部可解析（检查 53 个包）

$ node scripts/check-doc-scripts.mjs
✓ 已检查 1742 份文档的脚本引用，未发现阻断项。
  · 另有 71 处非阻断裸脚本名提示。使用 --all-bare 严格检查未知裸名。

$ node scripts/check-stale-doc-phrases.mjs
No stale doc phrases in 2388 files.

$ git diff --check
（无输出，退出码 0）
```

- `check-doc-scripts`/`check-stale-doc-phrases` 的计数为报告落盘后复跑值（报告文件本身计入文档/文件数）；
  `architecture --changed` 的 0 违规只代表当前 `HEAD`/干净工作树的变更闭包（空）与全局规则通过，不代表全量 131 个 managed 模块
  或 16 个 unmanaged 模块通过；本报告第 5 节的 `session-lifecycle` 公开方法超限是静态推导的潜在全量违规，未运行
  `architecture:report` 验证（不在本轮白名单）。
- 未运行：测试、构建、类型检查、lint、knip、freshness、`session-control-boundary.mjs`、CI `Verify`。
- 未验证：运行时权威写入、UI 实际交互、本轮报告之外的源码/规格改动；函数长度仅为启发式，例外“生效/失效”按当前
  `managedOnly: true` 策略静态推导。

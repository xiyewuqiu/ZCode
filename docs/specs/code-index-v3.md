# 本地代码索引 v3 规格

> 状态：实施中（2026-12-26）。权威范围：`packages/context-engine`、`packages/services/src/context`、
> Settings 的 `contextEngine` 页、Prompt Enhancer 链路。v4 会话协议不在此规格内。

## 1. 问题与目标

当前 V2 的四类问题：

1. **首查阻塞**：`queryContext` / `getRepoSymbolMap` / `traceReferences` 在未就绪时
   `await runFullIndex`（`packages/context-engine/src/indexer.ts:140-175`），大仓库首次工具调用可能等分钟级。
2. **索引会说假话**：`truncated` 只写 meta 不透出（`indexer.ts:608`）；无 grammar 文件静默降级；
   调用边在“冷启动 + 大批量变更”下可能整体丢失（`refsByFile` 不落库，`rebuildWorkspaceEdges` 先清全表）。
3. **语言矩阵只有 6 种**：`ContextLanguage` 不含 Dart/Java/Kotlin/Swift/C/C++/C#/PHP/Ruby，
   Flutter 工程索引为空。
4. **管理面重复**：每个 composer 一个状态胶囊、Settings 一个按工作区的卡片、TUI 一个轮询视图，
   三套轮询、三套语义，没有全局唯一入口。

目标：**单一权威、索引缺席也能工作、语言矩阵完整、状态完全透明、增强器单次透明改写**。
磁盘占用不是约束（允许全量重算、允许迁移索引根目录），禁止为省空间牺牲召回/精度/可解释性。

## 2. 单一管理页（硬约束）

**全局只允许一个索引管理入口**，复用现有 Settings `contextEngine` 区块：

- 不新增 `SettingsSectionId`，不新增侧栏项，不新增模块目录，不改 `architecture-policy.yaml` 的模块清单。
- 页面自上而下：
  1. **全局汇总**：工作区数、已启用 / 未启用数、总文件数、总 chunk/符号/向量数、正在索引数、
     失败数、总占用；顶部固定提示「索引默认关闭。大型仓库（建议 >1 万文件）才启用；小仓库 Grep 已足够。」
     ——不做仓库大小自动探测，不自动启用。
  2. **工作区列表**：每行回答四问——建没建（state）、建到哪（indexing/阶段）、全不全
     （file/chunk/symbol/vector/fileSummary/cochange/lineage + degraded/failed）、何时建（lastIndexedAt）。
     行内动作：重建、暂停、继续、取消、删索引、导出诊断；未启用行只保留「启用索引」和
     「删除索引」，已启用行多一个「关闭索引」（保留磁盘索引库）。
     未启用行必须能删：关闭索引只停构建与监听、保留磁盘库，用户想清掉这份遗留库时不能被迫
     「先启用再删除」。关闭态的只读摘要可能缺计数，无法据此判断磁盘上有没有库，所以删除不按
     `neverIndexed` 禁用——`deleteIndex` 对不存在的库是幂等 no-op，删除成功后行仍停在未启用。
  3. **现有配置**：`PromptEnhancerCard`、`ContextEmbeddingCard`、`ContextRerankCard`、`.zcodeignore` 编辑，
     原样平移，不复制第二份。
- 迁移映射（旧 → 新，不允许双份并存）：

| 旧 | 新 |
|---|---|
| `ContextIndexStatusCard`（按当前工作区一张卡） | 全局列表中的一行（能力不减少） |
| `ContextEngineSettingsSection`（只有卡片 + 配置） | 唯一页面外壳：汇总 + 列表 + 现有配置 |
| `WorkspaceIndexStatusCapsule`（点击触发重建） | 只读状态胶囊，点击跳到该页；**不再触发 refresh** |
| TUI `app-index-status`（挂载即 refresh） | 只读状态；**不再在挂载时 refresh** |

- 轮询：页面内**一个 owner hook** 订阅一次 `onDidChangeStatus`，全局一个定时器
  （有行在索引 3s，全闲 15–30s）。禁止按行 N 个 interval。
- 删除类动作复用 `ProjectRemovalDialog` 的“冻结选中 + 输入确认词”模式。

## 2.1 默认关闭（硬约束）

- **索引默认关闭**：`<indexRoot>/index-settings.json`
  `{ "version": 1, "workspaces": { [sha256(规范化绝对路径) 前 16 位]: { enabled, updatedAt } } }`，
  与 `context-v2.sqlite` 同根（Host/CLI/TUI 共享）；tmp + rename 原子写；缺失/损坏/未知版本 =
  全部未启用。磁盘上已有 `context-v2.sqlite` **不代表**启用。
- 打开项目、查询状态、轮询胶囊、挂载 TUI 一律不建库；`refresh` 在未启用时也不建库。
  唯一建库入口是 `enableIndex`（先写开关，再创建引擎并启动构建）。
- CLI `getContextEngine` 查开关后决定是否创建：未启用抛 `code: "index_disabled"` 的类型化错误，
  不创建引擎、不打开 SQLite。五个检索工具保持注册（工具清单按会话缓存），调用时返回一行
  `context_tool_index_disabled`：去 Settings → Context Engine 开启，或本轮改用 Grep/Read；不自动启用。
- `disableIndex`：写开关 false、取消在跑构建、停止文件监听、释放内存引擎，**保留**磁盘索引库；
  `deleteIndex` 才删目录并摘掉开关条目；`migrateIndexRoot` 必须把开关文件一起搬走。

## 3. M0 契约追加（只允许 optional，不改既有语义）

`packages/shared/src/context-engine.ts`：

- `ContextQueryMatchReason` 追加 `"literal" | "regex"`。
- `ContextQueryInput.mode` 追加 `"literal" | "regex"`。
- `ContextQueryResult` 追加 `indexMiss?: boolean`（无索引扫盘命中）。
- `ContextStatusSnapshot` 追加：
  `workspaceIdentity?`、`hostKey?`、`truncated?`、`degradedFileCount?`、`failedFileCount?`、
  `indexState?: "idle" | "building" | "paused" | "error"`、`lastError?`、`indexBytes?`、
  `languages?: string[]`、`worktreeKey?`、`indexEnabled?: boolean`、
  `readyChannels?: { fts: boolean; symbols: boolean; vectors: boolean; graph: boolean }`。

`packages/services/src/context/context.ts`（`IContextService`，全部 optional，旧 Host 可缺省）：

- `listIndexStatuses(paths, { startIndexing?: false })`：**只读**批量状态，禁止触发建库。
- `deleteIndex(workspacePath)`、`pauseIndexing` / `resumeIndexing` / `cancelIndexing`、
  `exportDiagnostics(workspacePath)`、`getIndexRootInfo()`、`migrateIndexRoot(newRoot)`。
- `enableIndex(workspacePath)` / `disableIndex(workspacePath)`：默认关闭下的唯一开关；前者是
  唯一建库入口，后者保留磁盘索引库。旧 Host 不实现时管理页只展示状态、不显示开关。

## 4. 里程碑与门禁

| M | 目标 | 门禁 |
|---|---|---|
| M0 | 契约冻结 + 基准 | 三条基准（冷启动首查/索引中查询/单文件增量）落 JSON；typecheck + 既有 context-engine 测试绿 |
| M1 | literal/regex 独立检索；索引缺席可用 | 删库后 literal 命中且标 `indexMiss`；默认 hybrid 逐字节不变 |
| M2 | 首查不阻塞；可暂停/取消；chunk 级复用 | 空库首查 P95 < 1.5s；改 1 文件只重算变化 chunk；refresh 幂等 |
| M3 | 语言注册表 + Dart/Flutter + P0 语言 | Flutter 工程 `symbolCount>0`、`chunkCount ≥ 源文件数`；每语言 fixture；`degradedFileCount` 可见 |
| M4 | 单一管理页 + 默认关闭 | 多工作区一览/重建/暂停/迁移自愈；一次刷新一次状态读；列表不触发建库；**打开项目/读状态不建库**；未启用工具返回一行可执行提示且不落库；启用后构建、关闭后保库 |
| M5 | 五工具 + `search_text` 决策契约 | 描述含默认/预算/截断/empty-vs-error/权威分层；`search_text` 2 万文件 P95 ≤ 300ms |
| M6 | 增强器对齐 Augment | 20k 字/3000 delta：`maxLongTask<200ms`、`maxFrameGap<100ms`；流式期间编辑器文本不变；取消逐字恢复含 mention；`strippedCitationCount=0` |
| M7 | 文档/门禁/清场 | 文档与实现逐条一致；v4 协议零 diff；旧轮询/旧卡片无残留 |

## 5. 所有权（互斥）

- **A 内核**：`packages/context-engine/src/**`（M1/M2/M3）。
- **B 管理页**：`packages/ui/src/context-engine-settings/**`、`WorkspaceIndexStatusCapsule.tsx`、
  TUI `app-index-status.ts`、`packages/services/src/context/**`（列表/生命周期实现）。
- **C 增强器**：`promptEnhancerCore.ts`、`packages/services/src/prompt-enhancer/**`、
  `usePromptEnhance.ts` / `PromptEnhanceControl.tsx` / `ChatPromptEditor` 预览槽、
  CLI enhancer runner、TUI `app-prompt-enhance.ts`、工具描述所在 `packages/contracts`。
- **串行栅栏**：`packages/shared/src/context-engine.ts`、`packages/context-engine/src/contract.ts`、
  `packages/services/src/context/context.ts` 由 M0 单人改完即冻结；后续只读。

## 6. 验证

- 本地只跑零依赖静态守卫；类型检查/Lint/测试以 CI `Verify` 为准。
- 新增 UI 必须有 e2e：管理页多工作区一览（全部默认未启用）+ 行内启用/关闭（关闭保库）+ 迁移自愈。
- 增强器新增 e2e：长文本流式不卡死 + 取消逐字恢复 + mention 节点存活。
- 索引新增基准脚本：冷启动首查 / 索引中查询 / 单文件增量，结果写仓库固定 JSON。

## 7. 决策记录（2026-12-26）

- **索引默认关闭、按工作区启用**：建库是大仓库分钟级扫盘 + 解析 + 写库，打开项目/读状态都不是
  用户要求索引的信号。开关放索引根（`index-settings.json`）而不是桌面 `settings.json`，因为
  Host/CLI/TUI 共享同一索引根，CLI 必须能读到同一份事实才能在工具调用时给出可执行提示。
  既有 `context-v2.sqlite` 不自动视为启用：历史数据不等于当前意图。
- **保留索引，不删除产品线**。索引是增强器的可插拔后端，不是主线；但既然保留，就必须做到
  单一权威、不阻塞、可解释。
- **`search_text` 暂不上线**：本仓库实测 `rg` 150–200ms vs trigram 73–84ms（约 2x），
  2 字查询 trigram 直接失效；只有合成 100k/400k 文件基准达到「P95 ≥5x 且假阴性为 0」才允许
  以 `literal` 最小形态上线，regex 必须交给线性时间引擎（rg 子进程或 RE2-WASM），不得用 JS
  `RegExp` 直接跑用户模式。
- **语义向量常驻缓存**：`vectors` / `file_vectors` 按 `(表, modelKey, data_version)` 缓存在
  `ContextSqliteStore`；本进程事务提交即失效，跨进程写入由 `data_version` 失效。语义查询不再
  每轮同步重读 100MB+ 向量表。
- **迁移用一致性快照**：`migrateIndexRoot` 对 `context-v2.sqlite` 使用 `VACUUM INTO`，不复制
  运行中的 `-wal`/`-shm`；校验改为 `PRAGMA integrity_check` + schema 版本一致，不再比较文件大小。
- **正则安全上限**：模式长度 >500、嵌套量词、反向引用一律拒绝并返回确定性空结果，避免
  ReDoS 挂住 Host 主线程。


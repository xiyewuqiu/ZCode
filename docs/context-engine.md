# Context Engine

本地多进程共享的代码上下文检索引擎（v3）。权威规格见 [specs/code-index-v3.md](./specs/code-index-v3.md)，
本文只保留当前实现事实；与规格冲突时以规格为准。

## 包与依赖方向

- `packages/context-engine`：纯 Node + `node:sqlite`（WAL + FTS5）+ `web-tree-sitter` WASM。
  不引入 Python、Docker 或原生 C++ 插件。
- grammar 来源：`@vscode/tree-sitter-wasm`（TS/TSX/JS、Python、Go、Rust、Java、C#、C/C++、PHP、
  Ruby、Bash）+ 包内 vendored `packages/context-engine/wasm/`（Dart、Kotlin、Swift、Scala、Lua，
  源自 `tree-sitter-wasms@0.1.13`，Unlicense）。`languages.ts` 定义语言映射，
  `scripts/context-engine-assets.mjs` 按来源、文件名和 SHA-256 校验运行时与 grammar。
- `packages/services/src/context`：对外暴露 `IContextService`（`getStatus` / `refresh` / `query` /
  `getRepoSymbolMap` / `queryLineage` + 可选 `listIndexStatuses` / `deleteIndex` /
  `pause|resume|cancelIndexing` / `exportDiagnostics` / `getIndexRootInfo` / `migrateIndexRoot` /
  `enableIndex` / `disableIndex`）。
- `apps/zcode-cli/packages/core`：注册 `search_symbols`、`trace_references`、`read_symbol_slice`、
  `get_repo_map`、`search_git_lineage` 五个只读工具，对主会话与 `Explore` 等只读子代理开放，
  与 Host 共享同一 SQLite 索引库。

## 开关：默认关闭，按工作区启用

- **索引默认关闭**。打开项目、查询状态、挂载 TUI、轮询胶囊都不是启用请求。管理页「启用索引」和
  本机创建项目时明确勾选「创建后启用代码索引」共用 Host `enableIndex`，后者在保存成功后才调用。
- 开关落在索引根下的 `index-settings.json`。本机沿用规范化绝对路径的 SHA-256 前 16 位作键。
  Host / CLI / TUI 共用开关，写入方在跨进程锁内重读、合并目标条目并原子替换。读到缺失、损坏或未知版本时
  不授权；只有文件不存在时写入方才能按空表初始化。关闭再启用会换 `enablementId`，旧实例不能借新授权继续写。
- 磁盘上已有 `context-v2.sqlite` **不代表**已启用：旧库只是历史数据，不会自动复活。
- CLI 侧 `getContextEngine` 先查开关；未启用直接抛 `ContextIndexDisabledError`
  （`code: "index_disabled"`），不创建引擎、不打开 SQLite。检索五件套仍保持注册（工具清单被
  会话缓存，临时过滤会留下陈旧清单）：其中依赖索引的四个（`search_symbols` /
  `trace_references` / `get_repo_map` / `search_git_lineage`）返回一行
  `context_tool_index_disabled`——去 Settings → Context Engine 开启，或本轮改用 Grep/Read；
  `read_symbol_slice` 直接读文件，不受开关影响。
- 关闭（`disableIndex`）停用并**保留**磁盘库；重新启用可复用已提交数据，不等于跳过变更扫描。
  删除（`deleteIndex`）才清理该工作区的索引目录和开关条目。

## 生命周期与实时同步

- Host 管理引擎和文件监听，CLI 检索和写后增量共用工作区索引。`indexEnabled` 只表示用户授权；
  `indexState` / `indexing` 表示代码构建状态，`vectorIndexing` 表示向量或摘要补算，`lineageIndexing` 表示历史刷新。
  三类任务独立，代码索引 `ready` 后仍可补算。只有旧 Host 缺少 `vectorIndexing` 时才用 `indexState === "idle" && indexing` 推断补算。
  完成代、关闭与删除的时序见[索引规格 §2.3–2.4](./specs/code-index-v3.md)。
- 每个 workspace 一份 `<cacheDir>/context-v2.sqlite`（WAL + `busy_timeout`），旁边一份
  `index-summary.json` 只用于全局列表的快速只读展示；摘要写入按工作区串行，失败不影响索引。
  没有驻留引擎时，历史计数不证明当前库完整。只读摘要不会打开 SQLite，也不能恢复上个进程的就绪、监听或后台任务状态。
- 变更检测：遍历遵守 `.gitignore` / `.zcodeignore` / 黑名单，先比 `(mtimeMs, size)`，变化候选再算
  SHA-256 与 AST。目录级 Merkle 摘要**未实现**，不要按旧文档假设存在。
- 实时增量：Host `FileWatcher` 与 Agent `Write`/`Edit`/`ApplyPatch` 触发防抖（250ms）单文件刷新
  （仅对已启用工作区）；超过 40 条路径退回一次全量刷新。查询支持内存级 `dirtyOverlays`，未保存内容优先于磁盘。
- `pause` / `cancel` 通过运行令牌打断构建，已提交的批次保留；`resume` 解除抑制。批次进度与
  `ready` 分开看，不能用 `fileCount`、`lastIndexedAt` 或某个通道有数据推断整库就绪。
- 当前 Host 的 `migrateIndexRoot` 对规范化后的同根请求只返回根信息；无法保证驻留 CLI、新 Agent 和重启后的
  Host 同步切根，因此明确拒绝跨根请求，不复制数据库，不修改开关。未来允许切换所需的一致性快照和
  校验条件见[索引规格 §2.5](./specs/code-index-v3.md)。
- 语义向量：`vectors` / `file_vectors` 按 `(表, modelKey, data_version)` 进程内常驻缓存，
  事务提交或跨进程写入即失效；语义查询不再每轮重读整表。
- 状态透明：`truncated`、`degradedFileCount`（AST 失败，不含 Markdown/JSON 等按设计的文本文件）、
  `failedFileCount`、`indexState`、`lastError`、`indexBytes`、`languages`、`readyChannels`、
  `worktreeKey`、`indexEnabled` 全部上报。

## 切片与检索

- **cAST 结构切片**：沿 Tree-sitter CST 递归切分，大函数拆分、相邻小声明合并、文档注释随声明归档。
- **混合检索**：符号精确、FTS5 `unicode61`、FTS5 `trigram`、量化语义向量（1-bit + Int8）、
  调用/导入/共变图、焦点邻域、dirty overlay，经 RRF 融合；可选 Cross-Encoder 精排。
- **精确检索路**：`mode: "literal" | "regex"`。有索引时用 trigram/FTS 收窄候选后回原文验证；
  索引缺席、库为空、或查询提不出探针（如 1–2 字字面量）时退回有界扫盘并标 `indexMiss: true`，
  结果来自磁盘实时读取而不是索引。
- 索引不可用或不完整时，模型本轮改用 `Glob → Grep → Read`；只提供增强器五工具时，已知路径和范围
  可用 `read_symbol_slice` 直读，其他事实保留为未验证。状态判据见[索引规格 §2.6](./specs/code-index-v3.md)。
- Embedding 不可用时退回词法与图检索；Rerank 不可用时保留 RRF 排序。

## 支持语言

- AST 符号、切片与引用边：TypeScript / TSX / JavaScript / JSX、Python、Go、Rust、Java、Kotlin、
  Swift、Dart、C、C++、C#、PHP、Ruby、Bash、Scala、Lua。
- Dart/Flutter：`function_signature` 与 `function_body` 是兄弟节点，提取时合并跨度；`part` /
  `part of` 按指令处理；注解参与文档注释起点回溯。纯 C 复用 C++ grammar。
- 需要 AST 的源码在 grammar 缺失或不兼容时降为文本切片与双 FTS，计入 `degradedFileCount`；
  Markdown / JSON 等按设计只走文本，不计降级。注册语言清单不是产物能加载 grammar 的证明，
  发行资产与运行时降级分开验收，见[索引规格 §2.7](./specs/code-index-v3.md)。

## 管理面

- 全局唯一入口：Settings 的 `contextEngine` 页（汇总 + 工作区列表 + 增强模型/Embedding/Rerank/
  `.zcodeignore` 配置）。不新增第二个管理页或模块目录。
- 汇总条包含工作区总数与「已启用 / 未启用」计数；页面顶部固定提示：
  「索引默认关闭。大型仓库（建议 >1 万文件）才启用；小仓库 Grep 已足够。」——不做仓库大小自动探测。
- 工作区按 `workspaceIdentity?.trim() || workspacePath` 区分；同路径跨 Host 的路由与断连规则见
  [索引规格 §2.2](./specs/code-index-v3.md)。未启用的行可直接「启用索引」或「删除索引」，不必先启用再清库。
  已启用的行还可重建、暂停/继续、取消、导出诊断、打开工作区或关闭索引；删除需输入确认词。
- composer 胶囊与 TUI 底栏只读状态，点击胶囊跳转到管理页；两者都不触发 refresh。

## Context Lineage（Git 历史索引）

- 读本地 `HEAD` 上最近非 merge 提交（默认 60 条，上限 200 条），过滤噪声提交，按 commit SHA 增量落盘。
- Git 历史与文件职责摘要的可选模型增强共用宿主选择逻辑：先看 `promptEnhancerModelSelection`，
  缺省时取 `preferredSelection`。无可用模型、超时或取消都保留确定性摘要，不阻断基础检索。
- `queryLineage` 供 `search_git_lineage` 与 Prompt Enhancer 调用。

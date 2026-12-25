# Context Engine

本地多进程共享的代码上下文检索引擎（v3）。权威规格见 [specs/code-index-v3.md](./specs/code-index-v3.md)，
本文只保留当前实现事实；与规格冲突时以规格为准。

## 包与依赖方向

- `packages/context-engine`：纯 Node + `node:sqlite`（WAL + FTS5）+ `web-tree-sitter` WASM。
  不引入 Python、Docker 或原生 C++ 插件。
- grammar 来源：`@vscode/tree-sitter-wasm`（TS/TSX/JS、Python、Go、Rust、Java、C#、C/C++、PHP、
  Ruby、Bash）+ 包内 vendored `packages/context-engine/wasm/`（Dart、Kotlin、Swift、Scala、Lua，
  源自 `tree-sitter-wasms@0.1.13`，Unlicense，SHA-256 记录在 `languages.ts`）。
- `packages/services/src/context`：对外暴露 `IContextService`（`getStatus` / `refresh` / `query` /
  `getRepoSymbolMap` / `queryLineage` + 可选 `listIndexStatuses` / `deleteIndex` /
  `pause|resume|cancelIndexing` / `exportDiagnostics` / `getIndexRootInfo` / `migrateIndexRoot` /
  `enableIndex` / `disableIndex`）。
- `apps/zcode-cli/packages/core`：注册 `search_symbols`、`trace_references`、`read_symbol_slice`、
  `get_repo_map`、`search_git_lineage` 五个只读工具，对主会话与 `Explore` 等只读子代理开放，
  与 Host 共享同一 SQLite 索引库。

## 开关：默认关闭，按工作区启用

- **索引默认关闭**。打开项目、查询状态、挂载 TUI、轮询胶囊都不建库；唯一会建库的入口是
  用户在 Settings → Context Engine 里对某个工作区点「启用索引」（Host `enableIndex`）。
- 开关落在索引根下的 `index-settings.json`：
  `{ "version": 1, "workspaces": { "<sha256(path) 前 16 位>": { "enabled": true, "updatedAt": 0 } } }`。
  与 `context-v2.sqlite` 同根，Host / CLI / TUI 三个进程看到同一份事实；写入是 tmp + rename，
  缺失、损坏、版本不符一律「全部未启用」。
- 磁盘上已有 `context-v2.sqlite` **不代表**已启用：旧库只是历史数据，不会自动复活。
- CLI 侧 `getContextEngine` 先查开关；未启用直接抛 `ContextIndexDisabledError`
  （`code: "index_disabled"`），不创建引擎、不打开 SQLite。检索五件套仍保持注册（工具清单被
  会话缓存，临时过滤会留下陈旧清单）：其中依赖索引的四个（`search_symbols` /
  `trace_references` / `get_repo_map` / `search_git_lineage`）返回一行
  `context_tool_index_disabled`——去 Settings → Context Engine 开启，或本轮改用 Grep/Read；
  `read_symbol_slice` 直接读文件，不受开关影响。
- 关闭（`disableIndex`）只取消构建、停止文件监听并释放内存引擎，**保留**磁盘索引库；
  重新启用继续增量，不重扫全仓。删除（`deleteIndex`）才会移除索引目录并摘掉开关条目。
- 索引根迁移会把 `index-settings.json` 一起搬到新根，避免迁移后所有工作区突然变「未启用」。

## 生命周期与实时同步

- **按需建库**：只有显式 `enableIndex` 才启动索引；`getStatus` / `listIndexStatuses` /
  管理页列表 / TUI 底栏都**不会**触发建库（未启用时连引擎都不创建）。
- 每个 workspace 一份 `<cacheDir>/context-v2.sqlite`（WAL + `busy_timeout`），旁边一份
  `index-summary.json` 只用于全局列表的快速只读展示；摘要写入按工作区串行，失败不影响索引。
- 变更检测：遍历遵守 `.gitignore` / `.zcodeignore` / 黑名单，先比 `(mtimeMs, size)`，变化候选再算
  SHA-256 与 AST。目录级 Merkle 摘要**未实现**，不要按旧文档假设存在。
- 实时增量：Host `FileWatcher` 与 Agent `Write`/`Edit`/`ApplyPatch` 触发防抖（250ms）单文件刷新
  （仅对已启用工作区）；超过 40 条路径退回一次全量刷新。查询支持内存级 `dirtyOverlays`，未保存内容优先于磁盘。
- 生命周期：`pause` / `resume` / `cancel` 在批次边界协作退出；已落库数据保留。取消不会留下
  `indexing:true`。
- 索引根目录迁移：对 SQLite 使用 `VACUUM INTO` 生成一致性快照，不复制运行中的 WAL 边车；
  校验 `PRAGMA integrity_check` 与 schema 版本一致后才切换根目录。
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
- 无可用 Embedding 服务时自动退回词法 + 图三路，不阻断检索。

## 支持语言

- AST 符号、切片与引用边：TypeScript / TSX / JavaScript / JSX、Python、Go、Rust、Java、Kotlin、
  Swift、Dart、C、C++、C#、PHP、Ruby、Bash、Scala、Lua。
- Dart/Flutter：`function_signature` 与 `function_body` 是兄弟节点，提取时合并跨度；`part` /
  `part of` 按指令处理；注解参与文档注释起点回溯。纯 C 复用 C++ grammar。
- 无 grammar 的文件照常进入文本切片与双 FTS，并以 `degradedFileCount` 可见；grammar 加载失败
  不影响进程启动。

## 管理面

- 全局唯一入口：Settings 的 `contextEngine` 页（汇总 + 工作区列表 + 增强模型/Embedding/Rerank/
  `.zcodeignore` 配置）。不新增第二个管理页或模块目录。
- 汇总条包含工作区总数与「已启用 / 未启用」计数；页面顶部固定提示：
  「索引默认关闭。大型仓库（建议 >1 万文件）才启用；小仓库 Grep 已足够。」——不做仓库大小自动探测。
- 未启用的行只显示「未启用」徽标与「启用索引」一个动作；已启用的行保留重建、暂停/继续、取消、
  删除索引、导出诊断、打开工作区，并多一个「关闭索引」。关闭不删库。
- 工作区行可执行：重建、暂停/继续、取消、删除索引、导出诊断、打开工作区；删除需输入确认词。
- composer 胶囊与 TUI 底栏只读状态，点击胶囊跳转到管理页；两者都不触发 refresh。

## Context Lineage（Git 历史索引）

- 读本地 `HEAD` 上最近非 merge 提交（默认 60 条，上限 200 条），过滤噪声提交，按 commit SHA 增量落盘。
- 可选模型增强复用宿主 `preferredSelection`，严格串行并支持取消；不可用时保留确定性摘要。
- `queryLineage` 供 `search_git_lineage` 与 Prompt Enhancer 调用。

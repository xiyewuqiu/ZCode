# Context Engine

本地多进程共享的代码上下文检索引擎（V2），服务于 Desktop Host、独立 Web Server、CLI/TUI 以及 Agent 工具。

## 包与依赖方向

- `packages/context-engine`：纯 Node + Node 内置 `node:sqlite`（WAL + FTS5）+ `web-tree-sitter` WASM 索引与检索内核；仅依赖 `web-tree-sitter`、`@vscode/tree-sitter-wasm`、`ignore`、`@zcode/shared`，不引入 Python、Docker 或原生 C++ 编译插件。
- `packages/context-engine` 同时导出 Prompt Enhancer 的纯核心与引用证据守卫（`guardEnhanceCitations`）；守卫只读 `EnhanceEvidenceTracker`，不依赖网络、索引实现或 UI。
- Prompt Enhancer 核心支持调用方显式传入外部资料：只做数据块格式化与来源追踪，不发起网络请求；外部正文不进入 system 段。
- 可选 MCP 只读检索由服务层注入 provider 实现；核心只负责超时、取消、合并来源和确定性回退，不依赖 MCP 适配器。
- `packages/services/src/context`：通过 `@zcode/context-engine` 暴露 `IContextService`（`getStatus` / `refresh` / `query` / `getRepoSymbolMap` / `queryLineage` / Embedding 连通测试与配置注入），由 Host 负责工作区监听、实时更新与可选模型增强。
- `apps/zcode-cli/packages/core`：注册 `search_symbols`、`trace_references`、`read_symbol_slice`、`get_repo_map`、`search_git_lineage` 五个只读工具，对主会话、`Explore` 等只读子代理及系统提示词统一开放，并与 Host 共享同一 SQLite 索引库路径。

## 索引与实时同步

- 按需冷启动、增量持久化：首次查询/刷新打开对应 workspace 的 `<cacheDir>/context-v2.sqlite`（WAL 模式 + `busy_timeout`），不在模块加载或应用启动时阻塞主线程。
- 统一工作区缓存路径：Host 与 CLI 默认共同落在 `{dataBaseDir}/.zcode/v2/context-index/<workspaceKeyHash16>/`，避免跨进程双写双份目录；当缓存版本不兼容时整库丢弃重建，不做旧格式迁移。
- 目录 Merkle 摘要与三阶增量校验：遍历时遵守 `.gitignore` 与黑名单，先比对目录摘要与文件 `(mtimeMs, size)`，仅变更候选读盘计算 SHA-256 与 AST 解析；支持按单文件/批次原地 `upsert` 与删除。
- 实时监听与未保存 Overlay：Host `FileWatcher` 与 Agent `Write`/`Edit`/`ApplyPatch` 文件变更会触发防抖（~150ms）单文件增量刷新；查询时支持传入内存级未保存/未提交 `dirtyOverlays`，零落盘即时参与检索与符号打分。
- 可扩展容量上限：默认支持最高 `20,000` 源码文件、单文件 `1.5 MiB`、并发 `6`，同时用 SQLite 按需存取替代整库 64 MiB JSON 全量重写。

## cAST 切片、多路混合检索与引用图

- **cAST 结构感知切片**：沿 Tree-sitter CST/AST 自顶向下递归切分代码块（大函数拆分、相邻小声明合并、前置 JSDoc/docstring/注释强制随声明归档，区间控制在约 350–900 tokens），并将文本与配置（Markdown/JSON/YAML/SQL/CSS 等）按段落切块。
- **跨包解析与符号调用图**：启动时解析工作区 `tsconfig.json`（`baseUrl` / `paths`）与 `package.json`（`name` / `exports` / `workspaces`），打通 `@/*`、`#src/*`、`@zcode/*` 跨包边；Tree-sitter 同步提取函数调用、实例化、类型/接口引用边写入 `symbol_edges`，支持精确引用追溯与个性化 PageRank RepoMap。
- **双 FTS5 + 量化向量混合检索（RRF 融合）**：
  - FTS5 `unicode61`：camelCase/snake_case 切词与 CJK 词元联合入库（取消单文件 48 词硬截断）。
  - FTS5 `trigram`：原生支持错误码、字符串字面量、精确子串及部分标识符匹配。
  - 可选量化语义向量：支持通过设置页接入本地 Ollama 或 OpenAI 兼容 `/v1/embeddings` 端点；向量同时保存 `1-bit` 二值签名（Hamming 粗筛）、`Int8` 标量量化（低内存余弦打分）与精选重排，经 RRF（Reciprocal Rank Fusion）与符号精确命中、调用图拓扑及焦点邻域融合排序。
  - 无可用 Embedding 服务或请求失败/超时时，无缝退回三路混合检索引擎（`FTS5 unicode61 + trigram + AST Call/Import Graph`），不阻断任何功能。

## 支持语言

- AST 符号、cAST 切片与引用边：TypeScript / TSX / JavaScript / JSX、Python、Go、Rust。
- 其余源码、脚本、样式、文档与配置按结构段落 + 双 FTS5 索引（可选向量化）。
- grammar WASM 加载失败时降级为文本切片，不影响进程启动。

## Context Lineage（Git 历史索引）

- 读本地 `HEAD` 上最近非 merge 提交（默认 60 条，上限 200 条），过滤纯噪声提交，按 commit SHA 增量落盘，不重复执行 `git show`。
- 可选模型增强复用宿主 `preferredSelection`，严格串行并支持取消；不可用时保留确定性摘要。
- `queryLineage` 检索历史决策、触及模块与边界条件（支持中英混合分词与 CJK bigram），供 `search_git_lineage` 与 Prompt Enhancer V2 调用。

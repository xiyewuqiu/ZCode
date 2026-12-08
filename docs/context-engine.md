# Context Engine

个人构建的原生代码上下文引擎，独立于 Desktop / Web / CLI 的 UI。

## 包与依赖方向

- `packages/context-engine`：纯 Node + WASM 索引内核，只依赖 `web-tree-sitter`、`@vscode/tree-sitter-wasm`、`ignore`。
- `packages/services`：通过 `@zcode/context-engine` 暴露 `context.query` / `context.repoMap` / `context.status` / `context.refresh` / `context.queryLineage`。
- `apps/zcode-cli/packages/core`：注册 `search_symbols`、`trace_references`、`read_symbol_slice`、`get_repo_map`、`search_git_lineage` 五个只读工具，并在系统提示词中引导“先定位、再追踪、按区间读取、最后查历史”的渐进式导航。

## 索引

- 首次查询/刷新才启动扫描，不在模块加载或进程启动时扫描。
- 遵守 `.gitignore` 与硬黑名单（`node_modules`、`.git`、`dist`、`out`、`build`、`coverage` 等）。
- 文件 SHA-256 指纹增量更新；删除文件从内存索引和持久化缓存中移除。
- 缓存位于 `<appConfigDir>/context-index/<workspace hash>/context-index.json`，原子写入，版本不兼容时整份丢弃。
- 默认上限：8000 文件、单文件 1 MiB、并发 4。

## 检索

- 标识符分词（camelCase / snake_case / 下划线）BM25 + AST 符号名精确命中 + 焦点文件邻近加权。
- 返回真实文件路径、符号签名、精确 1-based 起止行号和按需读取的代码片段。
- `getRepoSymbolMap` 基于文件级 import 图做 PageRank，在 `budgetTokens` 内输出紧凑符号骨架。

## 支持语言

- AST 符号：TypeScript / TSX / JavaScript / JSX、Python、Go、Rust。
- 其余源码按文本 BM25 索引，不产出符号。
- grammar WASM 加载失败时降级为文本索引，不影响进程启动。

## Context Lineage（Git 历史索引）

- 只读本地 `HEAD` 上最近 60 条非 merge 提交；lockfile、构建产物与纯格式化提交记为噪声并跳过。
- 缓存位于同一 workspace 缓存目录的 `lineage.json`，按 commit SHA 复用，已索引提交不重复执行 `git show`；原子写入，版本不符整份重建。
- 每条提交保存确定性摘要：intent、变更摘要、触及模块、关键文件/符号、边界情况；来源为提交说明、`--numstat` 与有界 diff hunk。
- `ContextService.refresh` 会启动后台增量刷新，但只等待代码索引；Git 历史索引不阻塞启动、查询或 UI 渲染。
- 可选模型增强复用宿主 `preferredSelection`（enhancerModel），严格串行、每轮最多 5 条、单次 45s 超时，`dispose` 时通过 AbortSignal 中止；模型不可用时保留确定性摘要。
- `queryLineage` 只对缓存摘要做本地 BM25/CJK bigram 检索，不调用模型、不读 diff。
- `search_git_lineage` 工具直接调用进程级 Context Engine 的 `queryLineage`，返回短 SHA、subject、intent/summary、模块/文件/符号与边界情况；历史缓存尚在后台构建时返回空结果并标记 `indexing`，Git 不可用或没有提交时以明确失败返回，由 Agent 退回 Read/Grep。

## 边界

- 不引入 Python、Docker、外部图/向量数据库或原生 C++ 模块。
- 不做旧索引格式迁移；缓存版本变化直接重建。
- 远程 workspace 的索引仍按本地文件系统处理；需要远端索引时应由远端 Host 自己提供。

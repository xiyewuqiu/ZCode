# Context Engine

个人构建的原生代码上下文引擎，独立于 Desktop / Web / CLI 的 UI。

## 包与依赖方向

- `packages/context-engine`：纯 Node + WASM 索引内核，只依赖 `web-tree-sitter`、`@vscode/tree-sitter-wasm`、`ignore`。
- `packages/services`：通过 `@zcode/context-engine` 暴露 `context.query` / `context.repoMap` / `context.status` / `context.refresh`。
- `apps/zcode-cli/packages/core`：注册 `search_symbols`、`trace_references`、`read_symbol_slice`、`get_repo_map` 四个只读工具，并在系统提示词中引导优先符号检索。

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

## 边界

- 不引入 Python、Docker、外部图/向量数据库或原生 C++ 模块。
- 不做旧索引格式迁移；缓存版本变化直接重建。
- 远程 workspace 的索引仍按本地文件系统处理；需要远端索引时应由远端 Host 自己提供。

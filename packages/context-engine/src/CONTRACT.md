# context-engine

基于 `node:sqlite`（WAL + FTS5 `unicode61` / `trigram`）+ `web-tree-sitter` WASM + `cAST` 结构感知切片 + Git Co-change 共变图 + 可选双粒度量化语义向量（`1-bit` + `Int8` + 文件职责摘要）与 `/v1/rerank` 交叉重排的本地工作区代码检索引擎。

不变量：

- 对外只通过 `index.ts` 与 `contract.ts` 暴露能力；SQLite schema、quantization、WASM parser 池与图谱解析均封装在内部。
- 禁止引入 Python、Docker 或外部原生 C++ 插件，必须兼容 ESM 与 CJS（Node >= 24 / Electron >= 44 内置 `node:sqlite`）。
- Host 与 CLI 针对同一 `workspacePath` 共享同一份 `<cacheDir>/context-v2.sqlite`（WAL + `busy_timeout`），借助 `data_version` 自动感知外部写入。
- 索引查询始终可退回词法+图谱三路检索，语义向量、文件 AI 摘要或 Rerank 缺失、禁用或超时不得阻断主链路。

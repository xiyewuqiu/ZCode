# context-engine

基于 `node:sqlite`（WAL + FTS5 `unicode61` / `trigram`）+ `web-tree-sitter` WASM + `cAST` 结构感知切片 +
Git Co-change 共变图 + 可选双粒度量化语义向量（`1-bit` + `Int8` + 文件职责摘要）与 `/v1/rerank`
交叉重排的本地工作区代码检索引擎（v3）。权威规格见 [docs/specs/code-index-v3.md](../../docs/specs/code-index-v3.md)。

不变量：

- 对外只通过 `index.ts` 与 `contract.ts` 暴露能力；SQLite schema、quantization、WASM parser 池
  与图谱解析均封装在内部。
- 禁止引入 Python、Docker 或外部原生 C++ 插件，必须兼容 ESM 与 CJS（Node >= 24 /
  Electron >= 44 内置 `node:sqlite`）。grammar 只允许 `@vscode/tree-sitter-wasm` 与包内 vendored
  WASM（Unlicense，SHA-256 记录在 `languages.ts`）。
- **语言词表只有一份**：`languages.ts` 的 `ContextLanguage` + 注册表；`contract.ts` 只做公开转出，
  不得再定义第二套 union。
- Host 与 CLI 针对同一 `workspacePath` 共享同一份 `<cacheDir>/context-v2.sqlite`（WAL +
  `busy_timeout`），借助 `data_version` 自动感知外部写入；`index-summary.json` 只是管理页的
  只读加速器，按工作区串行写入，失败不影响索引。
- 索引查询始终可退回词法 + 图三路检索；语义向量、文件 AI 摘要或 Rerank 缺失、禁用或超时
  不得阻断主链路。
- **索引默认关闭**：开关是索引根下的 `index-settings.json`（`indexRegistry.ts`，tmp + rename 原子写；
  缺失/损坏/未知版本一律未启用）。磁盘上已有 `context-v2.sqlite` 不代表启用；唯一建库入口是
  Host 的 `enableIndex`，`getStatus` / `listIndexStatuses` / 管理页列表 / TUI 底栏均不得隐式启动索引。
- 精确检索路（`literal` / `regex`）在有索引时只把索引当候选来源，命中必须回原文验证；
  索引缺席或有界扫盘时结果必须标 `indexMiss`，不得把「索引没给出候选」当成「代码里没有」。
- 生命周期入口是独立 `ContextIndexLifecycle`（`pause` / `resume` / `cancel`），不扩张
  `ContextEngine` 接口；旧引擎没有方法时调用方按只读快照降级。
- 状态必须可解释：`truncated`、`degradedFileCount`、`failedFileCount`、`indexState`、`lastError`、
  `readyChannels` 与计数同源于一次快照，UI 不得自行推算。

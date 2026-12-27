# context-engine

基于 `node:sqlite`（WAL + FTS5 `unicode61` / `trigram`）+ `web-tree-sitter` WASM + `cAST` 结构感知切片 +
Git Co-change 共变图 + 可选双粒度量化语义向量（`1-bit` + `Int8` + 文件职责摘要）与 `/v1/rerank`
交叉重排的本地工作区代码检索引擎（v3）。权威规格见 [docs/specs/code-index-v3.md](../../../docs/specs/code-index-v3.md)。

不变量：

- 对外只通过 `index.ts` 与 `contract.ts` 暴露能力；SQLite schema、quantization、WASM parser 池
  与图谱解析均封装在内部。
- 禁止引入 Python、Docker 或外部原生 C++ 插件，必须兼容 ESM 与 CJS（Node >= 24 /
  Electron >= 44 内置 `node:sqlite`）。grammar 只允许 `@vscode/tree-sitter-wasm` 与包内 vendored
  WASM（Unlicense，SHA-256 记录在 `languages.ts`）。
- **语言词表只有一份**：`languages.ts` 的 `ContextLanguage` + 注册表；`contract.ts` 只做公开转出，
  不得再定义第二套 union。
- Host 与 CLI 只在同一索引根、同一工作区身份和实际目录下共享 `<cacheDir>/context-v2.sqlite`
  （WAL + `busy_timeout`），借助 `data_version` 感知外部写入。`index-summary.json` 只是管理页的
  只读加速器，按工作区串行写入；冷读可保留历史计数，不能据此发布 `ready` 或恢复运行态。
- `enablementId` 约束实例能否继续写，运行令牌用于中断任务，SQLite 完成代决定 `ready`。关闭再启用
  不恢复旧实例的写权限；代码完成后，`vectorIndexing` 和 `lineageIndexing` 可独立推进。
- 恢复只短暂持有 WAL 读快照：同读完成凭据、文件基线、失败路径和计数，释放后才做异步 IO。
  写入顺序为「检查取消 → 有界等待 `BEGIN IMMEDIATE` → 锁内验代 → 同步写入 → 复核 → `COMMIT`」。
  保存点不发布成功；错误只能记在当前 `building` 代，不改上次完成时间。只有本代完成事务能同时
  清错并签发新时间。删除先撤销授权、排空摘要与句柄；仍有占用时拒绝删除，不强删活动 WAL。
- 索引查询始终可退回词法 + 图三路检索；语义向量、文件 AI 摘要或 Rerank 缺失、禁用或超时
  不得阻断主链路。
- **索引默认关闭**：开关是索引根下的 `index-settings.json`（`indexRegistry.ts`，tmp + rename 原子写；
  缺失/损坏/未知版本一律未启用）。磁盘上已有 `context-v2.sqlite` 不代表启用；唯一建库入口是
  Host 的 `enableIndex`，`getStatus` / `listIndexStatuses` / 管理页列表 / TUI 底栏均不得隐式启动索引。
- 精确检索（`literal` / `regex`）保留查询原文；空串不走焦点推荐。同路径草稿（包括空草稿）覆盖磁盘。
  只用必选探针收窄文件，按实时整份原文判定命中和行号；仅原始字节哈希一致时可附索引归属。
  完整非空索引的确定零命中不补扫、不标 `indexMiss`。无完成凭据、空库、无可靠探针或覆盖不全时，
  按工作区忽略规则和文件、字节、结果上限补扫，部分结果及扫盘结果标 `indexMiss`。
  路径消失按失效候选处理；读库失败直接上报，读盘失败不能返回成功的零命中，有可验证命中时保留部分结果。
  `查询准入 → SQLite 完成代与覆盖状态 → 原文核验 → 必要时补扫 → 发布前复核`；取消须归还在途句柄，
  换代后不复用旧候选、旧归属或旧零命中。
- 生命周期入口是独立 `ContextIndexLifecycle`（`pause` / `resume` / `cancel`），不扩张
  `ContextEngine` 接口；旧引擎没有方法时调用方按只读快照降级。
- 状态必须可解释：`truncated`、`degradedFileCount`、`failedFileCount`、`indexState`、`lastError`、
  `readyChannels` 与计数同源于一次快照，UI 不得自行推算。

## [C8 场景 2](../../../docs/specs/indexing-enhancer-v3.md#4-验收场景)：增强末帧交付

共享 runner 以原 `Run` 为准：`进度或末帧 → 逐个监听器校验订阅和原请求 → 复核证据 → 单次终态`。
验收：首个监听器在 `delta` 或 `progress` 中同步取消并复用同一 `requestId`，后续监听器跳过已撤销请求的待发预览和进度，
先收到旧 `error(cancelled)` 再收到新 `started`；旧请求不再生成，也不发 `done`。仅索引降级时仍按原候选重裁，不重发模型请求。

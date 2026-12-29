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

- 轮询：页面内**一个 owner hook、一个定时器**（有行在索引 3s，全闲 15–30s）。按目标 Host 分组，
  每组一次批读、一个 `onDidChangeStatus` 订阅；禁止按行 N 个 interval，也不能把所有路径发给当前页签的 Host。
- 删除类动作复用 `ProjectRemovalDialog` 的“冻结选中 + 输入确认词”模式；冻结的是目标身份与所属 Host，
  不是行号。确认时目标已断开、换绑或消失，不得改删同路径的另一行。

## 2.1 默认关闭（硬约束）

- **索引默认关闭**：所属 Host 索引根下的 `index-settings.json` 是开关的唯一事实源，
  `{ "version": 1, "workspaces": { [工作区索引键]: { enabled, updatedAt, enablementId? } } }`。同一目标的 Host / CLI / TUI
  读同一份；缺失、损坏、未知版本均不放行。已有 `context-v2.sqlite`、摘要或缓存引擎**不代表**启用。
- `enableIndex` 是唯一启用入口。除管理页外，只有[本机创建项目](./project-creation-repo-insights.md)时
  用户明确勾选、保存成功后才复用该入口。打开项目、只读画像、查状态、轮询、挂载 TUI 都不是授权。
  `getStatus` / `listIndexStatuses` 只读已有状态，不为读状态建引擎、开新库、启动监听或补跑后台任务。
  未启用时 `refresh` 和文件变更通知也不建库；启用后的首查可异步补建，不等待全仓扫描。
- CLI `getContextEngine` 未启用抛 `ContextIndexDisabledError`（`code: "index_disabled"`）。五个工具仍注册：
  `search_symbols` / `trace_references` / `get_repo_map` / `search_git_lineage` 返回一行
  `context_tool_index_disabled`，提示去 Settings → Context Engine 开启或改用 Grep/Read；
  `read_symbol_slice` 直接读文件。增强器缺索引可少用证据，不替用户打开索引。

## 2.2 工作区身份与 Host 路由

**先选 Host，再在该 Host 内操作路径**。全局管理页是一个视图，不是所有工作区共用一个 `contextService`。

```text
工作区目标（workspacePath、workspaceIdentity、remoteSessionId）
  ├─ 本机 → 窗口的 baseServices.contextService
  ├─ 远端 → 窗口连接注册表 → 匹配的 attachment.services.contextService
  └─ 远端等待连接 / 身份不匹配 → 停在该行，不发本机 RPC
目标 Host → 该 Host 的索引根、开关、引擎和监听 → 同一目标的快照 / 事件
```

- 工作区键为 `workspaceIdentity?.trim() || workspacePath`。tab 与 recent 去重、行内 pending / 错误、
  缓存、动作、诊断和事件回填都用同一键；仅本机无身份时按本机规则规范化路径。身份用已有工具构造、
  解析，不在 Windows 控制端对远端路径做 `resolve` 或转小写。不同 Host 的同路径、同仓不同 worktree 不合并。
- `remoteSessionId` 只定位当前连接，不作持久键。管理页、胶囊、检索和增强器均按目标解析服务，
  不能借用活动页签的服务；本机创建后启用也不随焦点切到远端。开关、库目录与摘要使用同一隔离域；
  本机沿用 `sha256(规范化绝对路径)` 前 16 位。路径型 RPC 只在已确定的目标 Host 内使用，身份不作文件路径。
- tab 优先于最近本机项目。行和删除确认要能区分设备；按实际 `contextService` 实例分组，不按路径分组。
  根信息与迁移只针对选定的 Host；跨 Host 汇总按行快照相加，不把本机根的占用当总占用。
- 订阅、批读、行内动作都要关联发起时的 Host、身份和连接代。快照的 `hostKey` / `workspaceIdentity`
  与目标矛盾时丢弃；旧 Host 缺字段时只能在原服务内匹配唯一目标。重连或同一 session 换服务后重新订阅、
  重读，不重放旧命令；旧响应、旧推送及动作前发出的慢轮询不能覆盖新状态。
- 断连显示离线，旧 Host 缺只读能力显示不支持，都不冒充未启用，不回退到可能建库的旧 `getStatus`。
  只有 `isProxyMethodNotFoundError` 确认缺方法时才对该服务的当前代停用对应能力；普通失败可重试，
  不影响其他 Host，也不自动重发写操作。

## 2.3 生命周期与线性化点

所属 Host 的 `IContextService` 串行处理同一工作区的生命周期命令；引擎负责批次和运行代，UI 不持有第二份开关。
同一根的注册表更新要跨进程互斥，**锁内重读 → 只改目标条目 → 同目录临时文件 → 原子 rename**。
`rename` 是开关对其他进程生效的点；单进程 Promise 链或只保证文件不写半份，都挡不住两个窗口互相覆盖。
只读门禁遇到坏文件默认关闭；写入和迁移时只有文件不存在可当空表，解析、版本、权限或 I/O 错误必须报错保留原件。
写开关失败不发布成功状态，`updatedAt` 只作展示，不作并发判据。
从未启用切至启用时生成新的 `enablementId`；已启用时重复启用保留原代，旧版无此字段的已启用条目按既有代读取。
借用、异步回写与提交必须仍属于取得实例时的授权代，不能只查 `enabled`。授权代与同一授权期间多轮构建的完成代分开。

| 动作 | 生效点与完成条件 |
|---|---|
| 启用 | `enabled:true` 提交后才准创建或复用引擎、挂监听、后台构建。返回表示已接受，不表示 `ready`；重复启用不重复挂监听，也不并发启动两次全量构建。 |
| 暂停 / 取消 | 同步置暂停或禁止自动重跑，并作废当前运行令牌；不等下一批写完才生效。已提交批次保留，暂停保留待处理变更，取消清空队列。查询、监听的大批量回退和配置热更新都不能当作显式继续。 |
| 继续 / 显式刷新 | 仅已启用时解除抑制。旧构建尚在退出时记住新意图，退出后只补跑一次；旧 `finally` 不得清掉新任务，也不因失败无限重跑。 |
| 关闭 | `enabled:false` 提交即拒绝新调用，包括命中驻留引擎的调用。同步摘下旧实例，撤销防抖、取消构建，等监听停止后返回，不等在途查询；空闲实例直接释放，忙实例在最后一次归还时释放。保留磁盘库，再启用须恢复监听。 |
| 删除 | **先撤销启用资格，再清盘**。禁止新借用，排空旧调用和待写摘要、关闭句柄，再移除该工作区目录及开关条目。目录确已不存在是幂等成功；其他失败向调用方报错，保留重试入口，不发“已删除”零值快照。 |

```text
Host 关闭准入 → 提交禁用 → 同步摘下旧实例、停止派发 → 后续请求不能借用旧代
  ├─ 关闭 → 发布未启用、保库；旧引用归零后释放
  └─ 删除 → 按命令准入时的授权代撤权 → 锁外排空旧借用与摘要 → 同根锁内复核原代并清盘 → 发布未启用零值
```

- 删除在 Host 接收命令时、进入同工作区命令队列**之前**，发起一次严格的 `readIndexDeletionTarget`，以该次打开的注册表快照冻结目标（区分无条目、旧版无代号条目、具名代，关闭时保留原代）。读取失败不能当作无条目，排队结束不得重新取样。
  等待前序命令、注册表写锁、监听停止、旧借用或摘要排空期间若另一窗口启用新代，即使它又关闭，旧删除也不得
  关闭新代、执行目录清理或移除新条目。重试必须重新准入；若前一条删除已摘掉原条目，锁内确认目录也不存在才幂等返回，不重做清盘。条目消失但目录仍在时拒绝沿用旧授权。
  清盘提交后若发布前已有新条目（即使新代又已关闭），不得向它推送旧删除的零值。发布复核只决定是否通知，不能重新指定删除目标。

- **借用与释放**：校验当前根、开关和实例代，取得实例并增加 `active`，中间不让出执行权。
  从当前表摘下是实例退休的线性化点，不是可以马上关库的信号。每次借用在 `finally` 归还；
  `active` 归零后只释放一次。尚未返回的 `watch()` 也要等到拿到 id 并 `unwatch`。LRU 只淘汰空闲实例；
  服务 `dispose` 先拒绝新调用，再等当前代和已退休代全部释放，重复调用等待同一结果。
- CLI 工具、增强器和 TUI 通过 `resolveSharedContextIndexRootDir` 对齐 Host。显式 `contextIndexRoot` /
  `ZCODE_CONTEXT_INDEX_ROOT` 是完整根，不能再拼 `context-index`；未指定时由数据根解析。`memoryRoot`
  只兼容直接调用内核的隔离环境。`getContextEngine` / `peekContextEngine` 与写工具回填使用本次调用的
  **根 + 工作区身份 + 实际路径**，先验开关再复用；写后通知只取现有实例，不为通知建库。
- 同一 Host 上的 `onDidChangeStatus` 按回调身份去重；重订阅后旧句柄退订不影响新订阅，释放最新句柄后无残留通知。重复启用只挂一份工作区监听，关闭时只归还一次。
- watcher、向量、文件摘要、Git 历史在异步恢复后、写库或发布前复核归属。旧回调不得重建目录或向新实例报进度。
- 监听器只知道工作区根发生变化、没有具体文件路径时，以工作区相对目录 `.` 通过 `applyFileChanges` 合并一次自动全扫，不调用显式 `refresh`。与具体文件通知同批时按根变更处理；暂停时保留、取消时丢弃，不能解除用户抑制。
- `index-summary.json` 只是只读列表的缓存。按发起顺序串行化整个「统计占用 → 写临时文件 → rename」，
  不能等异步统计完才排队。冷读可保留历史计数，但不打开 SQLite 复核完成代时，不能仅凭摘要把 `ready` 或
  `readyChannels` 标为可用，也不继承旧进程的 `watching` / `indexing` / `lineageIndexing`。
  缺摘要可返回 idle 零值，不能据此认定无库。关闭态优先显示未启用，不拿历史计数冒充就绪。

## 2.4 `ready` 只认完成代

**开关回答“允不允许用”，运行态回答“现在在做什么”，完成代回答“这份数据有没有建完”。**
运行令牌用于打断旧任务，完成代是 SQLite `meta` 中跨进程、重启后仍可验证的事实，两者不能互代。

```text
先持久化 index_build_state=building → 扫描 → 分批写文件 / chunk / FTS 与统计
  → 重建并重绑引用边 → 复核本代仍有效 → 同一事务提交 complete 与 last_indexed_at
  → 发布 ready；可选模型摘要、向量与 Git 历史进度独立，不阻塞代码索引就绪
```

- **完成事务提交才是线性化点**。首批落盘、`fileCount > 0`、有 chunk 或 `readyChannels` 都不是完成凭据；
  完整扫描的空仓库也可以 `ready:true`。增量写不能给未完成的首建补签完成代。
- `index_build_state` 一旦存在，只有 `complete` 可判就绪；`building` 即使带有上次的时间戳也不行。
  暂停、取消、扫描或边重建失败、进程退出都不得发布半成品。迟到的成功或失败不能推进新代时间、
  清新代错误或覆盖新代状态；失败保留 `lastError`，不用上轮 `ready` 推断本轮成功。
- 冷启动、跨进程 `data_version` 变化、查询和状态快照使用同一判据，既能认领外部完成也能撤销陈旧的
  `ready`。仅对没有该标记的旧库，兼容有效的正数 `last_indexed_at`；无完成凭据时保留数据、按未就绪处理，
  由已启用的构建路径补齐。中断后恢复要补齐缺失的引用，不能因文件时间和哈希未变就跳过边重建。
- 排空者只在有待处理路径或全量请求时取批；普通文件通知不换全量令牌、不重扫未通知文件。根、忽略规则或超出既有限额的通知才合并为自动全量。仅有待重试路径、不持有排空者不算正在构建；取消清空尚未执行的通知，不能因空队列或已丢弃的通知在继续时重扫。
- `maxFiles` 预算恰满不算截断；确认超额时本轮可提交完成代，须在首批文件处理前持久化 `truncated:true`，即使随后暂停也保留。目录或忽略规则读取失败只记构建错误，不凭失败推断超额，也不清除已有截断。重启、单文件增量和无变更通知均保留该事实，只有下一次覆盖完整的全扫才能在 `complete` 事务中清除。边重建中断或完成事务回滚时仍保留原截断标记。完成前的整图重建按本轮扫描覆盖度判断是否还需重绑，不能把上轮标记当成本轮结果。`ready` 不是覆盖完整的同义词。
- 扫描到但读取失败的文件保留上一版索引，按相对路径计入失败集合。全量构建同事务保存失败集合及计数；
  从完整代刷新时，能沿用旧行和旧边的可定位读取失败仅降低覆盖度，不让整库永久停在 `building`；首建或缺旧行不能据此补签。增量只在成功重读或确认删除后移除对应路径，不用一次成功清空其他文件的故障。旧库只有计数时等全量复核。
- 未就绪的 `literal` / `regex` 走有界扫盘并标 `indexMiss`；截断、失败文件、文本降级和各通道可用性
  分别上报，不能拿一次空结果证明“仓库里没有”。

## 2.5 SQLite 错误与索引根迁移

- **非损坏错误禁止删库**。按原始 `cause`、系统错误码和 SQLite 主码（`errcode & 0xff`）分类，
  只有 `SQLITE_CORRUPT`（11）/ `SQLITE_NOTADB`（26）可进入损坏恢复。先关闭句柄，确认独占后才处置
  该索引的主库与 `-wal` / `-shm`；`ERR_SQLITE_ERROR`、报错文案或缺表都不是损坏证据。
- `busy_timeout` 设在可能取锁的 PRAGMA 之前。`BUSY` / `LOCKED` 可有界等待；`READONLY` / `CANTOPEN` /
  `IOERR` / `FULL` / `NOMEM`、权限错误、缺 FTS5、普通 SQL 或未知错误一律保留原库及边车，
  向调用方和诊断暴露错误，不能吞成空结果。明确读到的 schema 版本不兼容单走版本迁移或受控重建，
  不能把读版本失败当作版本不匹配，更不能在通用 `catch` 中清库。
- `migrateIndexRoot` 是**根级互斥操作**，不是一次目录复制。拒绝空目标、源与目标互相包含及会覆盖已有数据的目标；
  规范化后同根为 no-op。不能排除旧根仍有写者或在途任务时，等待其退出或明确拒绝迁移，不跳过忙引擎继续切根。

```text
所属 Host 冻结该根的新写入和开关变更 → 停监听、排空引擎与摘要写入
  → 逐库 VACUUM INTO 暂存目录，带上 index-settings.json 和有效摘要
  → 逐库 integrity_check = ok、源目标 schema_version 一致，核对开关
  → 原子发布共享根（切换点）→ 清旧缓存，Host / CLI / TUI 按新根重新绑定
```

- 不复制运行中的 WAL / SHM，不按文件大小判等。读源失败不能当空根，读不到版本不能当校验通过。
  目标已存在开关或库时拒绝覆盖，写入前在锁内复核。切换前任何失败都保留旧根、开关和可用性；
  只清理本次暂存，不删源库或目标既有文件。以 `getIndexRootInfo` 返回的 `root` 为准，不能把 Promise 正常返回当成功。
- 单个 Host 改内存路径不会改变已启动进程的环境。若无法保证驻留 CLI、新拉起的 Agent 和重启后的 Host
  都能解析到同一根，必须明确拒绝全局迁移，不能宣称已持久切换，也不能让旧引擎继续写旧根。

## 2.6 模型拿不到索引时的同轮 fallback

- CLI 工具描述、实际返回和 Host / CLI 增强指令要讲同一件事：**没查到、没建完、没法查是三种结果**。
  `index_disabled` 是未启用；`building` 是首建尚无可用数据；`partial` 是已有部分数据但仍不完整；
  `unavailable` 是引擎或读状态失败；`empty` 是已启用但当前无索引数据。完整就绪的索引查某个词零命中
  不是 `empty`。预算超额后若增量删除了最后一条已索引文件，未覆盖范围仍在；非构建中即使零行也报告 `partial`，直到完整全扫消除截断。增强器用可选 `metadata.indexStatus` 记录上述状态，旧端缺状态不推断“没有”。
- 这五种情况都要给模型**本轮就能执行**的替代路径。提供文件工具时用 `Glob` 定位 → `Grep` 搜索 →
  `Read` 核实，已知路径可直接读。不要轮询索引、重试同一查询、要求用户先开启或把任务推到下一轮。
  只有增强器五工具时，不虚构额外工具：已知文件及行区间用 `read_symbol_slice` 直读，其余标为未验证。
  部分命中只作线索，保留最终引用守卫，见[增强器契约](../prompt-enhancer.md)。
- 可选模型失败不改变代码索引完成代。文件和 Git 历史保留确定性摘要，Embedding 不可用退回词法与图，
  Rerank 不可用保留 RRF 顺序；只用与当前 `modelKey` 匹配的向量，`usedVectors` / `usedRerank` 如实上报。
  交互增强无生成模型时明确报错、保留原稿，不能拿检索降级当作生成成功。

## 2.7 grammar 资产
- 语言到 grammar 的映射只认 `languages.ts` 的 `LANGUAGE_REGISTRY`。各发行入口共用一份资产清单，
  从声明依赖的包解析 `web-tree-sitter` 运行时、`@vscode/tree-sitter-wasm` 的 12 个 grammar（C 复用 C++）
  和包内 Dart / Kotlin / Swift / Scala / Lua 五个 vendored WASM。逐件核对文件名与 SHA-256；
  缺件、哈希不符或清单与注册表漂移必须阻断交付，不能只检查目录存在或复制数量大于零。
- 开发态从包内解析；Desktop Host（含 asar 解包）、内置 Agent 与远端 Node 产物按发布布局解析
  `@zcode/context-engine-wasm/<文件名>`，不从 `@vscode` 的入口倒推目录。独立 CLI SEA 从内嵌
  `context-engine/wasm/<文件名>` 读取字节，不依赖 cwd、源码树或用户安装的 `node_modules`。
  产物漏件不能按“支持该语言”验收；运行时缺件或 ABI 不兼容只将受影响源码降为文本切片与 FTS，
  计入 `degradedFileCount` 并可诊断。按设计走文本的 Markdown / JSON 不计降级。

## 3. M0 契约追加（只允许 optional，不改既有语义）

`packages/shared/src/context-engine.ts`：

- `ContextQueryMatchReason` 追加 `"literal" | "regex"`。
- `ContextQueryInput.mode` 追加 `"literal" | "regex"`。
- `ContextQueryResult` 追加 `indexMiss?: boolean`（无索引扫盘命中）。
- `PromptEnhanceResultMetadata` 可选 `indexStatus?: "index_disabled" | "building" | "partial" | "unavailable" | "empty"`，
  表示本轮证据的可用性（§2.6），不是新的工作区运行态。
- `ContextStatusSnapshot` 追加：
  `workspaceIdentity?`、`hostKey?`、`truncated?`、`degradedFileCount?`、`failedFileCount?`、
  `indexState?: "idle" | "building" | "paused" | "error"`、`lastError?`、`indexBytes?`、
  `languages?: string[]`、`worktreeKey?`、`indexEnabled?: boolean`、`vectorIndexing?: boolean`、
  `readyChannels?: { fts: boolean; symbols: boolean; vectors: boolean; graph: boolean }`。
  `indexState` 是代码构建状态。`vectorIndexing` 只由当前引擎的向量/摘要队列投影，冷读清零；
  旧 Host 缺此字段时才以 `indexState === "idle" && indexing` 兼容推断补算，不能把它计入正在建库数。
  向量总数反映磁盘统计，不是当前模型的进度或可用性。切换模型后，`readyChannels.vectors` 只认可与实际检索相同的 `modelKey`；
  新模型首批向量可检索时该通道即可用，不必等待补算全部结束。

`packages/services/src/context/context.ts`（`IContextService`，全部 optional，旧 Host 可缺省）：

- `listIndexStatuses(paths, { startIndexing: false })`：省略选项同样只读，不触发建库。管理页和胶囊
  不传 `true`；不能以 RPC 代理上存在同名函数判断旧 Host 一定支持。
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
| M4 | 单一管理页 + 默认关闭 | 每轮每个 Host 一次批读；**打开项目/读状态不建库**；未启用工具给出可执行提示且不落库；启用后构建、关闭保库、删除不复活、迁移后同根 |
| M5 | 五工具 + `search_text` 决策契约 | 描述含默认/预算/截断/empty-vs-error/权威分层；`search_text` 2 万文件 P95 ≤ 300ms |
| M6 | 增强器对齐 Augment | 20k 字/3000 delta：`maxLongTask<200ms`、`maxFrameGap<100ms`；流式期间编辑器文本不变；取消逐字恢复含 mention；`strippedCitationCount=0` |
| M7 | 文档/门禁/清场 | 文档与实现逐条一致；v4 协议零 diff；旧轮询/旧卡片无残留 |

## 5. 所有权（互斥）

- **A 内核**：`packages/context-engine/src/**`（M1/M2/M3）。
- **B 管理页**：`packages/ui/src/context-engine-settings/**`、`WorkspaceIndexStatusCapsule.tsx`、
  TUI `app-index-status.ts`、`packages/services/src/context/**`（列表/生命周期实现）。
- **C 增强器**：`promptEnhancerCore.ts`、`packages/services/src/prompt-enhancer/**`、
  `usePromptEnhance.ts` / `PromptEnhanceControl.tsx` / `ChatPromptEditor` 预览槽、
  CLI enhancer runner、TUI `app-prompt-enhance.ts`、工具描述所在 `apps/zcode-cli/packages/contracts`。
- **串行栅栏**：`packages/shared/src/context-engine.ts`、`packages/context-engine/src/contract.ts`、
  `packages/services/src/context/context.ts` 由 M0 单人改完即冻结；后续只读。

## 6. 验证

- 本地只跑零依赖静态守卫；类型检查/Lint/测试以 CI `Verify` 为准。
- 管理页 E2E 覆盖多工作区一览（默认未启用）和行内启用 / 关闭（关闭保库）。当前 Host 的根目录验收是同根不变、跨根明确失败且原库仍可用；仅在具备 §2.5 的共享切换能力后才验收迁移成功路径。
- 增强器新增 e2e：长文本流式不卡死 + 取消逐字恢复 + mention 节点存活。
- 手动采样：`node --import tsx scripts/benchmark-context-index.ts`。在临时合成工作区内采样，不读取或修改用户项目和开关；
  每轮用新引擎和空缓存，记录首次 `queryContext`、已提交部分批次但尚未就绪时的同一查询、完整建库后
  一次 `applyFileChanges` 的耗时。增量提交后须能检索到新符号。错过建库窗口、构建失败或增量无效的轮次不能当作成功样本。
  全部轮次成功后才写 `out/context-index-v3.json`，含环境、原始毫秒值和 P50/P95。这是冷索引而非冷操作系统缓存；
  采样不接入门禁，也不将没有实际运行的指标写成基准。

### 6.1 索引验收场景（要求，不是执行记录）

并发场景在指定步骤挂起，交错请求后再释放；同时核对 RPC 目标、磁盘与最终快照，不靠等待固定秒数判断成功。

| 场景 | 预期 |
|---|---|
| 未启用或已启用但冷启动，依次打开项目、列表、胶囊和 TUI | 不建库、不挂监听、不触发模型；旧摘要写着 building 也不显示仍在运行。未启用时四个索引工具给出提示，读切片仍可用。 |
| 两个窗口同时切换不同工作区；同一工作区连点启用、关闭、再启用 | 两个条目都保留；最后一次成功命令生效，只有一份当前引擎和监听。旧 `watch()` 迟到须解除，旧查询归还后只释放一次。 |
| 两个索引根指向同一路径，仅 A 启用；另给 CLI 指定会话记忆目录 | Host、CLI、TUI 与增强器读取选定根的开关；B 不得借到 A 的实例。切根后写工具通知不写回旧库，不在记忆目录另建索引。 |
| 开关文件为未知版本或读取被拒绝 | 读门禁不放行；切换、删除和迁移均不得用空表覆盖原文件。 |
| 挂起占用统计、摘要落盘和查询，分别在关闭、删除、服务释放后放行 | 已关闭的 Host / CLI 缓存不能再接单；关闭保库，删除后目录不复活。注入删除失败须报错，修复后可重试，重复删除成功。 |
| 删除分别在注册表锁前、旧查询归还和摘要排空处挂起；其他窗口启用新代，保留开启或再次关闭 | 旧删除报授权变化；不摘新代、不碰其目录、不发删除成功快照。原来关闭或没有条目时同样受保护。 |
| 原代清盘时另一窗口已排队启用、写入新摘要后又关闭 | 已提交的清盘不重做；原代零值在释放注册表锁前同步投递，不得在解锁后迟到覆盖新代的保库计数。 |
| 文件数恰好达到预算，再增加一个文件全扫、重启、只通知预算内单文件，最后移除多出文件再全扫 | `truncated` 依次为 false、true、true、true、false；超额时增强器标 partial，普通增量不吸收未通知文件；排空后不再自动取批。 |
| 文件提交后引用边写入失败 → 缩小预算重试，调用方落在预算外 → 恢复预算完整全扫 | 截断重试可 `ready:true`，但不证明预算外旧行已有完整引用。首次恢复完整覆盖时，即使调用方的时间和哈希没变，也要补齐调用边、核对显式导入目标，完成事务才清 `truncated`。 |
| CLI 已借出查询且增量正在读文件，另一窗口关闭再启用；不先调用 `get` / `peek`，直接放行旧写入 | 旧授权代不得修改文件行或完成代；旧引用拒绝新调用。原借用无论成功或失败，最后一次归还才释放一次，不能摘掉新实例。 |
| 首建提交首批后暂停或取消，另一连接读取并重启；旧任务退出前重复点继续 | 已提交行保留，`ready` 和各 `readyChannels` 均为 false；暂停且有行按 `partial` 提示。查询和通知不能接管 `building` 代，显式继续只补一代。完整空仓重启仍 `ready:true`；边重建失败不签完成代，旧回调不能清错。 |
| 完整库冷读状态，再追溯调用方；另一连接只通知该调用方改名并移除最后一次引用，另留一个未通知文件 | 冷状态不认领就绪，首次追溯复用原完成代；增量返回时新代已提交，未通知文件未入库，未改动定义仍在。原读端能观察到调用边归零，新符号可查，重复同一通知不再换代。 |
| 本机与两个远端路径相同，切活动 tab、断连、重连并倒序返回批读与推送 | 三行独立；只对所属 Host 读写，断连行不发 RPC，旧连接不回填。冻结删除目标不漂移；远端页签激活时创建本机项目仍只启用本机主目录。 |
| 另一进程持写锁，或注入只读、磁盘满、读 schema 失败、未知开库错误 | 主库和 WAL / SHM 不被删除或替换，错误可见；解除占用后能读原数据。另用确认为损坏的夹具验证恢复分支。 |
| 迁移含未 checkpoint 的提交、关闭保留库及开关；再注入忙写者、快照或校验失败 | 成功后已驻留与新进程均读到新根、原开关及最新提交；失败不切根、不丢旧数据、不覆盖目标已有文件。 |
| 分别模拟索引五种不可用或不完整状态，再对完整非空索引查询不存在的词 | 核对模型实际收到的状态与同轮回退提示。文件工具可用时直接查原文；只有五工具时仍能直读已知切片，不编造引用。`trace_references` 无定义、无候选时保留 `hits="0"`、`call_sites="0"`、`files_scanned="0"`，不报引擎错误或 `empty`；仅有定义时不把定义行计作调用。 |
| 代码刚完成，向量从零增长到首批可用，再结束补算；另测旧 Host 缺字段、显式 `vectorIndexing:false` 和重启冷读 | 代码 `ready` 不回退，列表建库数不增加，胶囊和 TUI 不显示代码建库。首批可检索不代表补算结束；仅旧 Host 用 `idle && indexing` 判断。冷读不延续补算。 |
| 本机和远端分屏路径相同，开始增强后取消并发起第二次，倒序送达旧请求的 delta、done、reject | 只向所属 Host 发起和取消；Git 现场和草稿不跨工作区。停止恢复原稿与 mention，用户接管则保留输入；旧请求不能回填、终止新请求或再次提交。 |
| 摘要限流、向量服务离线、精排超时 | 保留确定性摘要和基础检索结果，不伪报向量或精排命中，不改写 `ready`。 |
| 在无源码树的发布目录解析 TS 与五种 vendored 语言，再分别移除、替换一个 WASM | 正常产物须实际提取符号；缺件或校验值不符使资产校验失败。运行时受损只降级对应语言，文本可检索，其他语言仍有符号。 |

### 6.2 交错边界补充验收（2026-12-27）

```text
通知 → WorkspaceIndexRuns 取非空批 → 文件与边写入 → SQLite 完成事务发布覆盖事实
删除准入快照 → 原代禁用 → 锁外排空 → 原注册表锁内复核、清盘、摘条目、同步通知 → 解锁
```

- 普通增量在取得写代前失败，取消后继续：保留原完成代与诊断，已丢弃的路径和诊断都不是全扫意图；没有新批次就不排空。暂停期间有完整代时仍可查已有地图与引用；同 Host 增强器与 CLI 都经内核第二参数传递单次调用的取消信号，不向共享 DTO 塞信号。中止一次请求后同一库仍可查询。
- 文件已提交、边写入中断，先以 1 个文件、再以 2 个文件的预算重建 3 文件仓库：两轮都截断，第二轮仍须补回新纳入的未变调用方；第三轮完整覆盖才清标记。旧截断不能证明本轮预算内每条边都曾建完。非法 `truncated` 值不能按未截断对外发布；增量不修订覆盖事实。整扫删除降级文件后，计数按删除后的实际行发布。
- `forgetIndexEntry` 的可选同步提交通知只供 Host 在原锁内发布零值，不等订阅者，不二次选择目标。让另一个窗口在清盘中排队启用再关闭：零值必须早于新代写入；清盘失败、代号变化或摘条目提交失败均不通知。只读快照跨代至多重新采样一次，持续变化只报该行不可用，不递归等待稳定，也不补建。
- 无行且记录了失败文件仍是覆盖不全（`partial`），不是空库；首建正在扫描且无行、当前构建错误和明确禁用分别保持 `building`、`unavailable`、`index_disabled` 的优先级。增强器各跳交付见[增强器契约](../prompt-enhancer.md)。

### 6.3 C8 核心边界缺陷证据与验收（2026-12-27）

本轮只收口 CLI 核心上下文边界，不改共享协议、索引内核或增强器编排器。以下证据来自当前检出源码，先于实现修复记录，避免把“无输出”当成成功事实：

- **降级事实被伪装成成功**：`apps/zcode-cli/packages/adapters/src/context/git-snapshot.ts` 的 `execGitNoThrow` 已丢弃失败命令的 stdout/stderr，但 `resolveGitSnapshot` 仍把空状态拼成 `gitStatus: "clean"`，并在 git 无法启动时回退 `HEAD` / `main`。验收要求：仓库判定继续只由 `.git` 文件系统事实给出；Git 命令失败时省略不确定的分支、主分支、状态和提交字段，`env-info` 只能显示 `(unknown)`，不得宣告干净或伪造分支。
- **截断标记与读取事实可能跨时刻**：`apps/zcode-cli/packages/adapters/src/context/index.ts` 先 `stat` 再 `readFile().subarray()`，文件在两步之间增长或缩小时，`bytesRead`、`sizeBytes` 与 `truncated` 可以互相矛盾。验收要求：有界读取和最终尺寸以同一打开句柄为准；读到上限或句柄观察到仍有剩余字节时必须保留 `truncated: true`，否则必须为 `false`；上下文正文继续带 `[File truncated: …]`，不得用未截断正文冒充完整指令。
- **嵌入搜索调度与执行门禁不能分叉**：`apps/zcode-cli/packages/core/src/embedded-search/capability.ts` 与 `shell.ts` 分别持有默认分支和 prelude 门禁；验收要求：显式关闭或 Bash 不可用时 provider-visible 工具面、执行上下文 `enabled` 与 shell prelude 均关闭；任何降级都必须保留 `Glob` / `Grep` 或给出本轮可执行的 Bash fallback，不得因为没有 prelude 就继续宣告嵌入搜索可用。
- **代际与证据由上游固定，核心边界不得重借**：删除索引的清盘授权代、增强器的每跳证据复核由索引内核/增强器契约持有；本边界只能透传当前调用的取消与状态，不在上下文构建器里缓存旧代、补发旧清单或把降级结果升级为 ready。验收要求：关闭后旧上下文只显示降级，不能触发新建库；增强器每次生成前和终稿守卫前都能观察到上游的失权结果。

交错验收顺序固定为：

```text
Git/指令有界读取 → 事实字段（unknown / truncated） → provider-visible 分支决策
  → 上游授权代与证据复核 → 同轮 fallback；任何失败不得静默改写成 clean / complete / ready
```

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
- **根目录切换以跨进程一致为前提**：当前 Host 仅接受同根 no-op，跨根明确拒绝，不能给驻留 CLI
  和重启后的 Host 留下两套写入目标。将来放开切换必须满足 §2.5，以 `VACUUM INTO` 取得一致性快照，
  核对 `integrity_check`、schema 版本和开关，不复制运行中的 `-wal` / `-shm`，不比较文件大小。
- **正则安全上限**：模式长度 >500、嵌套量词、反向引用一律拒绝并返回确定性空结果，避免
  ReDoS 挂住 Host 主线程。


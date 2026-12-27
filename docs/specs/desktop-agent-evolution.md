# ZCode 桌面 Agent 平台演进规格（jcode 对照 + 可执行路线）

> 状态：执行中（2026-12-26）。本文是唯一路线图；实现细节以各模块 spec 为准。
> 目标：把二开 ZCode 做成**最统一的桌面 Agent 开发环境**——单一会话权威、单一管理入口、
> 可解释的成本与状态、可组合的多智能体协作。允许全部回滚：每次里程碑独立提交与 tag。

## 1. 基线与边界

- 基线提交：本文件同批提交（index v3 + 默认关闭 + 增强器预览流式 + 单一管理页 + 创建项目 Tier 1）。
- 许可：jcode 为 MIT（`_research/jcode/LICENSE`）；例外是 `vendor/form-mermaid` 的
  FormLang Community License，**禁止生产复用**。ZCode 为 Apache-2.0，MIT 思想/代码可吸收，
  需登记 `THIRD-PARTY-NOTICES`。
- 不设“风险大于收益”门槛；但每个改动必须有回滚点、独立门禁、可测证据。
- 不做的事：不引入 Rust 运行时、不照搬 jcode 的 TUI/daemon 实现、不删除我们更强的代码索引。

## 2. jcode 对照结论（只保留可执行事实）

### 2.1 它真正强的三件事

1. **会话归服务**：daemon 持有会话，客户端 attach/detach；`/reload` 原地 exec 不丢会话。
   这是 19ms warm launch、0.67MiB 边际内存、多端 attach 的唯一真实来源。
2. **每轮为缓存前缀服务**：prompt 拆 static/dynamic；memory 作为末尾 user 消息注入；
   KV cache 指纹与冷缓存事件；压缩时重置 cache tracker；工具结果超预算**拒收**并告知成本。
3. **协作状态归服务**：Swarm 成员/车道/计划/告警是 daemon 对象，可快照恢复；消息以软中断
   在安全点注入；完成交接 = 车道进度 + 截断报告 + 输出尾；`await_members` 是一等操作。

### 2.2 它的弱项（不要照抄）

- **没有仓库索引**：只有 ripgrep + outline + trace + “已见证据回灌”；embedding 是默认不编译的遗留。
  我们的 symbols/chunks/edges/FTS5/trigram/PageRank 对 agent 更有用。
- Swarm 是**单机 daemon 注册表**，不是分布式协议；没有跨机共识/选主。
- turn 内工具串行；并行在 daemon/swarm 层。我们已有 `parallelGroups`，照抄会倒退。
- 权限几乎全靠人工审批；它用“静态风险评估 + Reflect 门”（≥25 字 justification，禁止 yes/ok）。
- 0.67MiB/19ms 是特定口径的边际值；19ms 对比表引用的是两个月前的竞品数据。

### 2.3 关键证据路径

- 会话归属：`J/docs/SERVER_ARCHITECTURE.md`、`J/docs/SESSION_RUNTIME_OWNERSHIP.md`
- 一轮对话：`J/crates/jcode-app-core/src/agent/turn_execution.rs`、`turn_streaming_mpsc.rs`
- 压缩安全：`J/crates/jcode-compaction-core/src/lib.rs:277`
- 工具策略：`J/crates/jcode-app-core/src/tool/mod.rs:161-330,1039-1165`
- 风险门：`J/crates/jcode-command-risk/src/gate.rs:26-70`
- Swarm：`J/crates/jcode-app-core/src/server/state.rs:145-152`、`server/file_touch_service.rs:26-58`、
  `tool/communicate.rs:511-524`、`server/swarm.rs:1683-1800`
- 代码搜索：`J/crates/jcode-app-core/src/tool/agentgrep.rs:150-270`
- 记忆：`J/docs/MEMORY_ARCHITECTURE.md:5-30,78-120`
- 测试/形式化：`J/verification/README.md`、`J/tests/e2e`

## 3. 我们的根因（按影响排序）

1. **会话归属**：每窗口一个 window-scoped Host、每 workspace 一个 CLI；会话 ≈ 进程。
   证据：`Z/docs/performance/session-open-workspace-catalog.md:40-41`（中位 2704ms / 预热 796ms）。
2. **成本不可观测**：cache hit 只在输入框事后展示，生产 <78% 不显示；无冷缓存事件。
3. **协作状态散在提示词**：子 agent 关系靠消息约定，缺共享车道对象与窄冲突告警。
4. **质量基线不足**：`verify.yml` 五 job、733 e2e，但 e2e 不在 verify；无渲染/协议属性测试。

## 4. 目标架构原则（长期不变量）

- **单一会话权威**：会话属于 Host/服务，窗口/终端只是 surface；任何 attach 必须有
  owner/lease、runtime UUID、单调 turn 号，迟到事件不得污染新视图。
- **缓存前缀纪律**：static（system/tools）在前，dynamic（memory/环境/日期）在后；
  每轮记录前缀指纹与 cache_read；冷缓存可见、可归因、但不阻塞。
- **工具契约**：每个工具默认值、预算、截断/拒收、empty vs error、权威分层写清；
  高风险工具需 `intent` + 可选 Reflect 理由。
- **索引可说“不知道”**：默认关闭，按工作区身份显式启用。未启用、未就绪、被截断、
  语言降级、读取失败与确实无命中要能区分。`ready` 只认代码索引完成代，不按文件数猜。
- **单一管理入口**：索引、模型、增强器、插件都只有一个页面/一个状态源；
  禁止按会话/按卡片复制控制面板。
- **无静默降级**：任何降级必须进状态与 UI，不得只在日志里。

## 4.1 中央执行与多端接入的验收合同（目标，非验证记录）

团队投影沿用会话 `subagents`：Desktop、Web、移动端在活动面板的运行成员下显示服务端确认的委派任务与归属数量，结束成员保留结果摘要。只接受当前协调者的展示字段，旧端缺字段时保持原布局；展示信息不生成取消凭据。后台成员 parked 期间仍应显示归属，恢复同一成员时以新投影为准，不追加虚假成员。

```text
Desktop / Web / Mobile / CLI / TUI / External API
  → 当前执行环境的服务入口 → workspace + session 路由及 owner/lease 校验
  → CLI lifecycle reservation → CommandInbox 串行准入 → Runtime 执行
  → journal / 投影提交 → publisher 排空 → 释放执行租约 → 再判定可回收性
                           ├─ desktop-continuous：直接转发
                           └─ web-remote-replayable：快照 + 水位 + 缺口修复
```

- 本地执行服务持有 Worker，窗口只持有连接。Main 只管进程和路由，不保存任务副本。远端使用对应 Source Server，禁止用同路径替代连接身份。工作区键为 `workspaceIdentity?.trim() || workspacePath`，实际 cwd 保留 worktree。并发恢复只发布一个 Runtime；撤销先封写、确认旧实例空闲并排空，再转移；拒绝旧连接、旧轮次、旧实例的迟到结果。命令重试用原 commandId 与原意图，不从草稿重建。
- 关闭页签、窗口、刷新和崩溃只摘除相应观察者。关闭最后窗口同样不能杀死活跃任务。CLI 是执行、排队、交互、后台工作及收尾事实的唯一判定者，`ready` 不等于空闲。未确认空闲不得接管或按超时强杀；显式退出服务与停止任务分别处理。只读端不得写，显式接管成功后重新绑定；失联不隐式升级。
- 会话与消息由 CLI 持久化，组织态仍由 Host 持久化。快照缺席不删除，恢复历史不重发；无确定回执的外部副作用标记结果未知，需确认，不按成功或可自动重试处理。只有可证明安全且具幂等凭据的步骤可续做。
- 团队关系和版本化计划使用 RuntimeTaskRegistry / Workflow 的真实状态；依赖、认领和完成证据受版本约束。个人 Todo 不作为团队执行事实。调度限制在飞资源而非成员总数；共享只读定义，不共享工作区权限或可变执行内容。并行工具遵守分组；跨进程冲突按工作区、worktree 和范围隔离；报告可读后才能发布文件指针；并行失败必须结算每个已启动成员。
- 所有入口复用模型候选、权限和工具契约，保留会话选择；缓存归因区分实测、估算和缺失；压缩不拆工具配对。启动/挂接耗时按真实事件记录，禁止记录正文或凭据。索引只做缺陷收口：增量不转全量、截断事实保留、删除绑定授权代、每次生成复核证据；未启用或撤权允许直读降级并告知用户。
- 验收：同时冷恢复与双窗口争写；无观察者时执行、审批、队列及排空后回收；接管与旧命令竞争；断线重连、慢端缺帧与重放去重；未知结果不重复执行；不同远端同路径互不串线；并行节点失败、报告投递与文件冲突。场景和源码不等同于已运行通过。

### 4.1.0 多入口并发与退出裁决（验收要求，不代表已运行）

同一执行环境的窗口、CLI 及后台任务必须复用既有归属，不以“发现了一个可用进程”代替获得执行权。窗口专属的原生能力和远端连接仍按端口隔离。挂接、创建、重试、重挂、接管和后台唤醒要遵守相同的提交边界：

```text
目标解析 → 向原执行者路由 / 无主时预留 → 校验当前连接及写权 → CommandInbox 查账并准入
  → 执行或复用既有回执 → 持久化及发布收尾 → 释放本代 → 重新判断可回收性
界面脱离 → 撤销该端口和观察者 → 保留仍有工作、在途路由或恢复预留的执行者
```

| 交错 | 必须可观察的结果 |
| --- | --- |
| 工作区和会话相同、不同窗口并发打开，期间发生重载或断线 | 只有一个合法执行者；只读端不借用写连接；旧端口的关闭、回执和错误不得影响新端口 |
| 后台派发、重挂和最后一个窗口关闭同时发生 | 按原目标选择执行者；未知结果不改投；不得在可用性未决时强杀或另起第二个执行者 |
| 同一命令号并发重投、意图不一致、持久化或投递失败 | 同意图只准入一次，不同意图拒绝；未知副作用不能当作“未执行”；只恢复历史时不得重发 |
| 多成员失败、取消或等待与重连交错 | 每个已启动成员恰有一次终态；报告指针可读；等待和资源占用有界，旧代回调不能清除新代登记 |
| 远端同路径、不同来源或 worktree 并存 | 操作按来源和逻辑身份路由，文件使用实际目录；未确认绑定不切回本地，客户端不伪造执行状态 |

CLI 接线以连接代、原 record / runtime 和 Core 执行号分别判定投递、驻留和轮次资格。三者不能互相替代：

```text
NDJSON 连接 → server 捕获本代 → lifecycle 独占预留 → 恢复并复核历史 → 发布 ready
  → CommandInbox → 草稿落盘 → session_input → Core started_turn → ACK
  → 原轮 completion → 终态写入、事件与可发帧排空 → 归还收尾引用 → 退休后释放预留
child 持久提交 → 驻留注册 → 原父子与本代 Host 确认绑定 → 允许要求绑定的首发
```

- 冷读不能发布错号或已删除记录。历史先行的首帧不是写权；加入既有恢复时重读独占恢复后的历史，不另起恢复或重发输入。
- 首发来源与执行意图一致；落盘或绑定期间撤销资格，不得向替身发布或启动。已落账但尚未提交 Core 的输入按原命令结算；绑定失败保留已提交 child 和可重试事实。父或子停止应中断等待，不得靠超时释放预留。
- 换接撤销旧反向请求、逻辑订阅和未提交首帧；复用请求号时旧读写、关闭和迟到回调不能消费新批次或取消新任务。投影故障只停止捕获的前台执行。退出先封住入口，单个释放观察器或外围资源失败不得漏记请求归还或跳过运行时清理。

### 4.1.1 并行模型失败的取消结算合同

并行 workflow 的停止由 CLI 执行链唯一裁决，禁止在 service、driver 或 projection 侧另写一份终态：

```text
模型永久失败
  → engine 标记本轮已停，锁定 stopped(provider) 和 ProviderStop
  → 逐个取消尚未结算的已准入 ask：已派发的先中止其独立的 AbortSignal
  → 每个这样的节点恰发一次 node-settled(cancelled)（含已入队但未派发的 ask）
  → 持久化停止原因与失败明细，run-settled(stopped/provider) 是本轮最后一条事件
  → running 节点行保留，resume 重放；任何迟到成功/失败不得改写 run 终态或 output
```

验收必须锁定以下事实，不能把断言放宽成「已派发的兄弟才算」或只检查 run 级 stopped：

- 失败 actor 与兄弟都须创建真实 child runtime 并建立父子任务链接。双请求场景以两边都进入模型适配器为前提，兄弟请求必须在该节点结算前收到取消。每个在飞或排队的 ask 恰有一次 `node-settled(cancelled)`，无 `failed` 替代或重复结算；不为尚未送到引擎的脚本调用虚构节点。
- 幂等边界是本次执行及其 ask 实例；迟到的 turn、stats、complete 不能改写已结算结果或接管下一次执行。已接受提交的正常收尾仍可回填本轮用量和转录边界。停止不等待忽略信号的模型，释放资源仍须等待实际收尾。
- 本地注册表仍持有 run 时，以本地执行为准：外来终态行不能覆盖停止原因、失败明细、可恢复标记或产物；注册表缺席才读持久化结果。只给 `completed` 投影同一份 `output` / `result`，未返回值时字段缺席，`null` 是合法值。
- 取消后的 ask journal 行保持 `running`，provider stop 的快照、会话枚举和 `run-settled` 使用同一停止原因与失败信息。resume 复用 runId 和 actor 会话，重新执行这些节点，不复制任务链接或沿用旧取消信号。
- 规格场景需要覆盖：两个真实 actor 并行运行、一个 actor 永久模型失败、兄弟收到取消、失败后 resume、以及迟到终态不污染恢复前后的输出。源码中的场景不是已运行通过的验证记录。

## 5. Wave 0（立即执行，1–5 天/项，全部可单测）

| # | 改动 | 落点 | 验收 |
|---|---|---|---|
| 0.1 | 工具调用强制 `intent`（含 MCP） | `packages/contracts/src/tools/*`、`core/src/tool/*` | 缺 intent 校验失败；活动流/冲突告警可读 |
| 0.2 | 冷缓存预警 | `ConversationComposer` + usage/cache 状态 | TTL 将尽/过期提示；每次 write 只提醒一次；估算 TTL 不提示 |
| 0.3 | 启动阶段埋点 | `local-ttft` / desktop host | App→Host→Agent→首帧→可输入五段进 CI 基线 |
| 0.4 | 超预算工具结果拒收 | `core/src/tool/result-persistence-format.ts` | 超预算返回“成本 + 请收窄”；不再静默截断 |
| 0.5 | 压缩安全边界 | `runtime/methods/compact*.ts` | 纯函数 `safeCutoff`；禁止切在 tool_use/tool_result 之间；单测覆盖 |
| 0.6 | 取消 epoch 化 | `runtime/command-queue.ts` | 连按 Esc 不互相抵消；陈旧句柄不能中断新 turn |

实现说明（0.1 / 0.4，2026-12-26）：

- **0.1 `intent`**：强制与否由工具契约显式声明 `ToolMetadata.requiresIntent`（Write/Edit/ApplyPatch/
  Bash/NodeRepl 与 MCP 代理为 true，只读与协议类不声明）。registry 据此把 `intent` 投影进 provider
  schema 的 `required`，executor 在 Hook/权限之前集中读取、归一化并从执行入参摘掉（MCP server 与内置
  zod schema 都看不到它），归一化后的值写进既有 `ToolCallStarted` 载荷的 `intent` 字段。能力判据
  `isToolIntentRequired` 仍是新工具「该不该声明」的唯一依据，由契约测试守住。
- **0.4 超预算拒收**：`ToolResultBudget.maxModelTokens`（缺席时按 `maxModelBytes / 3` 推导，环境变量
  `ZCODE_TOOL_RESULT_MAX_TOKENS` 覆盖，`0` 显式关闭）是单条结果的 token 预算。artifact 落盘成功、
  工具自定界投影与官方 CUA 帧照旧；只能截断且超预算时改为返回带成本与收窄建议的可恢复错误，
  并记录 `tool.result.over_budget` 日志事件。

### 5.1 创建项目 Tier 2（2026-12-26）

创建弹窗单页补齐两件事，不新增页面/导航/状态面：

- **只读仓库画像**：`IProjectService.inspectProjectRoots({ hostId?, roots })` 复用索引扫描约定
  （`scanWorkspace` 的黑名单与 ignore），有界 5,000 文件 / 1.5s，返回语言、文件数、截断、Git 分支、
  包管理器；不建索引、不开 SQLite、不调用模型。旧对端返回 `null`，UI 只隐藏画像。
- **创建后启用索引**：仅本机创建可勾选，默认不勾选。保存成功后取已创建项目的主目录（缺省取首个 root），
  经本机 base services 异步调用 `contextService.enableIndex`；即使当前页签是远端也不能借用它的 Host。
  保存失败不启用，启用失败不回滚创建、不阻塞关闭或导航。关闭、删除仍只在索引管理页操作。
- 规格：[创建项目 Tier 2](./project-creation-repo-insights.md)。

### 5.2 代码索引 v3 的交付边界

单一管理页不等于单一 Host。以下是交付条件；线性化点与逐项验收以[代码索引 v3](./code-index-v3.md) §2、§6 为准。

```text
管理页 / 胶囊 → 工作区身份 + 当前连接 → 所属 Host 的 IContextService
  → 共享开关决定准入 → 引擎提交完成代 → 原 Host 推送 → 仅更新仍绑定该目标的行
```

- **路由**：本机与两台远端打开同路径须分三行。每个服务独立批读、订阅和执行动作；断连不转本机，
  换绑不接旧推送、不重放删除。`remoteSessionId` 选连接，不能替代持久的 `workspaceIdentity`。
- **生命周期**：关闭先拒绝新借用、保留磁盘库；删除须等待旧引擎、监听和摘要写入退出。首批入库后取消，
  重启仍未就绪；完整扫描的空仓可就绪。锁竞争、权限或版本错误不删库，迁移须校验快照及开关后再切根。
- **模型 fallback**：未启用、首建中、部分可用、引擎不可用或空索引都要在同轮给出替代步骤。
  有文件工具就用 `Glob → Grep → Read`；增强器只有五工具时直读已知切片，其余标为未验证，不编造引用。
- **grammar 资产**：Desktop Host、内置 Agent、远端和独立 CLI SEA 都要从交付资产实际提取符号。
  发布时缺件或哈希不符不能通过验收；运行时加载失败保留文本检索并显示降级。

## 6. Wave 1（1–6 周，中等）

| # | 改动 | 落点 | 验收 |
|---|---|---|---|
| 1.1 | 窄文件冲突告警 | Host 文件触碰索引 + `steerTurn` | 仅 mod×mod；行区间 overlap + intent；无 diff；可折叠；首次编辑才报 |
| 1.2 | 完成交接带车道快照 | `subagent/completion-notification.ts` | todo 未完成项 + 最终报告 ≤4000 字 |
| 1.3 | `await_members` | 子 agent 工具 | 一次调用等 N 个目标状态，超时/可后台 |
| 1.4 | 只读会话旁路 | **并入 Wave 2 会话常驻**（本 Wave 不做跨 Host 伪 attach） | 同一 Host 内多 pane 只读共享已由 `SessionDataLayer` lease 覆盖；跨窗口 attach 需共享会话传输 |
| 1.5 | KV 缓存监视器 | `context/builder.ts` 指纹 | 冷缓存事件；误报率可测 |
| 1.6 | 静态风险分级 + Reflect | 新 `tool/risk.ts` | 20 条启发式；高风险要求 justification |
| 1.7 | TUI LaTeX/resume 预览（图片待 OpenTUI 能力） | TUI 纯函数预处理器 + 选择面板预览 | LaTeX 子集转换/整体回退；预览只读；图片需 renderable/协议 API，未实现 |

### 6.1 完成交接带车道快照（1.2 实现契约）

- **唯一事实源**：child 会话自己的 todo 列表，即 `SessionStorePort.readTodos({ sessionID })`；
  不新增第二套任务/车道存储。runner 通过新端口 `readChildSessionTodos` 读取，装配方
  （`runtime/methods/subagent.ts`）把它接到父 runtime 的 `sessionStore`。
- **时机**：`finalizeBackgroundCompletion` / `finalizeBackgroundFailure` 认领终态之前读取，
  失败只记 `warn` 并退回「无车道快照」；读取不阻塞认领与通知入队的同步顺序。
- **通知形状**：`<task-notification>` 内新增 `<todo-progress completed="N" total="M">`，
  未完成项按 `- [in_progress|pending] 内容` 列出（最多 10 条、单条 120 字，超出记
  `<omitted>` 条数）。终态报告 `<result>` 统一截到 4000 字并追加
  `[truncated: read the full report from <output-file>]`，上限在格式器里施加，调用方绕不过去。
- **边界**：`killed`/`stopped`（停止入口）必须在提交 killed 的同一段同步代码里入队，
  不能等待异步读库，因此不带车道快照；`parked` 是中间通知，也不带。

### 6.2 窄文件冲突告警（1.1 实现契约）

- **索引**：`runtime/file-touch/` 维护进程内、按工作目录隔离的 `FileTouchIndex`。
  只有 `ToolExecutionResult.fileMutations`（写/改）会登记，读操作永不登记。
  登记项：路径（相对工作目录）、本次改动的行区间（来自 `structuredPatch` 的 hunk 新区间）、
  工具名、`intent`（Wave 0.1 的调用意图）、时间戳。
- **告警条件**：另一会话在同一工作目录**改**了一个本会话此前**改过**的文件，且两侧行区间相交
  （任一侧无区间即视为整文件，按相交处理）；同一 `(目标会话, 路径, 修改方会话)` 只报一次，
  目标会话自己再次编辑该路径时重置。不做 diff 传输。
- **投递**：复用 `steerTurn`（`delivery: "guide"`、`inputPresentation: "task_notification_steer"`），
  不新增事件类型；目标会话没有可 steer 的活跃轮时丢弃并记 `debug`（不排队、不新起一轮）。
  一批结算内的多条冲突按目标会话合并成一条，跨结算用 200ms 窗口合并（`flush()` 可立即冲刷）。
- **跨进程边界**：同一执行端的 CLI 通过私有目录异步交换限时、不可变的修改元数据，不交换正文、原始路径、diff 或自由文本意图。数据根、工作区身份、连接与实际工作树共同隔离；两端各自复核读取权限，仅本地持有的编辑代可收到提示。告警不提供写锁或跨机离线投递，详见[跨 CLI 窄文件冲突告警](../../apps/zcode-cli/docs/design/v2/tool/file-touch-conflicts.md)。

### 6.3 TUI LaTeX/resume 预览（1.7 实现契约）

- LaTeX→Unicode 是 TUI 侧纯函数预处理器（`app-math.ts`）：只覆盖可一维投影的子集，无法识别、
  未闭合或代码块内的公式**整体回退原文**；不新增渲染 owner，不产出 ANSI/控制字符。
- `/resume` 选择面板增加只读预览块；TUI 只接受调用方给的 `preview` 行，没有数据时退回既有
  `secondary`/`meta`，不猜消息内容、不新增状态存储。
- **图片未实现**：`@mbears/opentui-react@0.2.15` 没有 image renderable，也没有终端图片协议写入 API；
  `TerminalCapabilities` 只有 sixel/kitty 标志。需要 OpenTUI 暴露 image renderable 或 core 提供
  协议写入 + 能力探针后再做，不在本 Wave 用假占位符冒充。
- 规格：`docs/specs/tui-math-resume.md`。

## 7. Wave 2（架构级，单独立项）

- **会话常驻 server**：窗口只是 surface；需重做 Host/CLI 生命周期、附件/权限代理、
  owner/lease 与断线恢复。与 `docs/v4-refactor/08-phasing.md` 的 v4 协议不混用。
- **只读会话旁路（原 1.4）**：合并到此项。当前每个桌面窗口各有自己的 window-scoped Host，
  会话流只活在该 Host 与它启动的 CLI 之间；`main` 的 `BroadcastHub` 只转发广播消息与 opaque
  claim，不承载会话事件。因此第二窗口无法在不伪造数据源的前提下只读 attach。必须先有
  Wave 2 的共享会话传输/注册表，再让第二窗口以只读 lease 订阅；写接管仍走 owner/lease。
  在共享传输落地前不做「第二窗口伪 attach」。
- **journal 化持久化**：追加 journal + 周期快照；消除事件流/DB 双写。
- **跨平台产物**：macOS/Linux 打包、签名、公证、双通道更新。
- **稳定外部 API**：hello/能力协商、HTTP/stdio 双 transport，供第三方客户端。

## 8. 明确不做

- 不引入 jcode 的 Rust daemon/TUI 代码；只借协议语义与架构。
- 不复用 `vendor/form-mermaid`（许可限制）。
- 不做 self-dev 自改二进制热重载（与 Electron 签名/更新/审计冲突）。
- 不退化 hooks 信任模型；不把 worktree 交给模型。
- 不删索引、不做 `search_text`（基准未过：本仓库 rg 150–200ms vs trigram 73–84ms，2 字失效）。
- 不按“每会话一张卡”复制控制面板；不新增第二套轮询。

## 9. 执行与回滚

- 每个 Wave 项 = 独立提交 + 独立门禁；Wave 0 可并行，Wave 1 按依赖串行。
- 本地只跑零依赖守卫（`node scripts/verify-local.mjs`、`architecture-check`）；
  类型/Lint/测试以 CI `Verify` 为准。
- 基线 tag：`v4.2.0-agent-baseline.1`（本文件同批提交）。任何 Wave 合并前先确认该 tag 可回滚。

## 10. 参考

- jcode：[README](https://github.com/1jehuang/jcode)、`docs/HARNESS.md`、
  `docs/SERVER_ARCHITECTURE.md`、`docs/SWARM_ARCHITECTURE.md`、`docs/MEMORY_ARCHITECTURE.md`
- Prompt caching：[Claude docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)、
  [Earendil](https://earendil.com/posts/prompt-caching/)、[arXiv 2601.06007](https://arxiv.org/html/2601.06007v2)
- Compaction：[Pydantic](https://pydantic.dev/docs/ai/harness/compaction/)、
  [Context Compaction Theory](https://arxiv.org/html/2608.01326v1)
- Daemon 会话：[hydra-acp](https://github.com/smagnuso/hydra-acp)、[agentd](https://agentd.dev/docs/coding-agent/)、
  [Cline hub-spoke](https://docs.cline.bot/sdk/architecture/hub-spoke)
- 并发冲突：[CoAgent](https://arxiv.org/html/2606.15376v1)、
  [Multi-Agent Concurrency Control](https://tacnode.io/post/multi-agent-concurrency-control)

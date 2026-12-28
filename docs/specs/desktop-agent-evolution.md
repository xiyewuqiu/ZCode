# ZCode 桌面 Agent 平台演进规格（jcode 对照 + 可执行路线）

> 状态：中央执行与多端接入分项实施中（Wave 3.8），未取得覆盖本轮工作树的 Verify 或实机验收结论。本文维护跨模块目标、里程碑与验收边界；专题规则与基线口径见[分项规格索引](./README.md)，逐项静态证据和缺口见[规格与实现复核](../reports/spec-implementation-review.md)。
> §1–3 是立项时的对照与问题，§4 是目标，§5–7 区分已接入的源码和待验收项；不据此宣称运行通过或已发布。
> 状态标记：`已接入` 只表示当前检出源码已有入口或接线；`目标` 表示合同仍待验收；`⛔ 已退役` 只表示旧路径不再是当前实现。源码入口、历史记录和场景表都不能替代 Verify 或实机验收。
> 目标：把二开 ZCode 做成**最统一的桌面 Agent 开发环境**——单一会话权威、单一管理入口、
> 可解释的成本与状态、可组合的多智能体协作。允许全部回滚：每次里程碑独立提交与 tag。

## 1. 基线与边界

- 立项基线：`v4.2.0-agent-baseline.1`（index v3 + 默认关闭 + 增强器预览流式 + 单一管理页 + 创建项目 Tier 1）。后续变化见 §5–7。
- 许可：外部对照项目 jcode 为 MIT；例外是该项目 `vendor/form-mermaid` 的
  FormLang Community License，**禁止生产复用**。ZCode 为 Apache-2.0，MIT 思想/代码可吸收，
  如引入代码需按文件登记来源与许可。
- 不设“风险大于收益”门槛；但每个改动必须有回滚点、独立门禁、可测证据。
- 不做的事：不引入 Rust 运行时、不照搬 jcode 的 TUI/daemon 实现、不删除我们更强的代码索引。

## 2. jcode 对照结论（只保留可执行事实）

### 2.1 它真正强的三件事

1. **会话归服务**：daemon 持有会话，客户端 attach/detach；`/reload` 原地 exec 不丢会话。
   19ms warm launch、0.67MiB 边际内存是外部项目的对照值，不是本仓库的测量或验收阈值。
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

`J/` 代表[外部 jcode 仓库](https://github.com/1jehuang/jcode)立项时的源码树；以下路径和行号只用于追溯对照，不要求本仓库检出或打包这些文件。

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

## 3. 立项时的问题与现行入口

| 原始问题 | 现行入口 |
| --- | --- |
| 窗口与执行进程生命周期耦合，冷开成本高 | [历史打开耗时口径](../performance/session-open-workspace-catalog.md)与 §7 驻留、交接；不再用窗口数推断 Worker 数 |
| 命中率汇总无法解释单次冷缓存 | [请求级观测与提醒](../context-cache-hit-rate.md)，见 0.2、1.5 |
| 仅靠提示词描述成员协作，无法判断等待与冲突 | §6 交接、等待与文件触碰；计划状态见[动态工作流](./dynamic-workflow-plan.md)，CLI 入口为 [`runPlanCommand`](../../apps/zcode-cli/packages/cli/src/workflow-plan/command.ts) |
| 代码检查、场景与实机证据混淆 | [验证门禁](../ci/verify-gate.md)与[会话覆盖矩阵](../testing/conversation-session-e2e-coverage-matrix.md)分开记录，不按用例数量推断通过 |

## 4. 目标架构原则（长期不变量）

- **单一会话权威**：会话属于 Host/服务，窗口/终端只是 surface；任何 attach 必须有
  owner/lease、runtime UUID、单调 turn 号，迟到事件不得污染新视图。
- **缓存前缀纪律**：static（system/tools）在前，dynamic（memory/环境/日期）在后；
  每轮记录前缀指纹与 cache_read；冷缓存可见、可归因、但不阻塞。
- **工具契约**：每个工具默认值、预算、截断/拒收、empty vs error、权威分层写清；
  `intent` 按工具契约声明；[静态风险门](./tool-risk-reflect.md)判为 high 时另需有效 `justification`，两者均不代替权限审批。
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

- Host 的 `session/list` 是只读查询，不能排在等待 Host 回答的请求之后。显式 ID 只查持久身份，沿既有父链确认目录来源，不激活 child；普通列表与 V4 工作区索引不得合入同路径的其他来源、其他远端连接的驻留项或未发布的实例。指定数量上限时合并后仍须遵守；旧连接协商的目录字段不传给新 Host。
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

## 5. Wave 0（基础能力已接入，验收按项取证）

CLI 路径相对 `apps/zcode-cli/packages/core/src/`。以下描述已有实现入口，不表示所有交错、性能目标或 CI 基线已验证。

| # | 已接入 | 关键入口 | 验收边界 |
| --- | --- | --- | --- |
| 0.1 | 按声明校验 `intent` | `tool/tool-intent.ts`、`tool/executor/call-runner.ts` | 需声明的工具缺失时拒绝；意图随 started 事件投影，不透传给 handler |
| 0.2 | 冷缓存预警 | [提醒规则](../../packages/ui/src/v4/composer/promptCacheColdWarningRules.ts) | 保留期将尽/已过期，按锚点去重；估算 TTL 不提示，不阻断发送 |
| 0.3 | 启动阶段埋点 | [阶段定义与基线格式](../performance/startup-stages.md) | App → Host → Agent → 首帧 → 可输入；仅有采样点不等于 CI 已采到全平台基线 |
| 0.4 | 超预算工具结果拒收 | `tool/result-persistence-format.ts`、`tool/executor/result-serialization.ts` | 见 [Context Economics §6](./context-economics.md)；拒收的是模型上下文中的结果，不是工具调用 |
| 0.5 | 压缩安全边界 | `runtime/helpers/compact-selection.ts` 的 `safeCutoff` | 不拆声明与结果；重试、截断与配对见[压缩合同](../../apps/zcode-cli/docs/design/v2/compact/README.md) |
| 0.6 | 取消 epoch | `runtime/command-queue.ts` | 同代重复取消幂等，旧句柄不打断新 turn |

实现说明（0.1 为 2026-12-26 切片，0.4 以当前专题为准）：

- **0.1 `intent`**：强制与否由工具契约显式声明 `ToolMetadata.requiresIntent`（Write/Edit/ApplyPatch/
  Bash/NodeRepl 与 MCP 代理为 true，只读与协议类不声明）。registry 据此把 `intent` 投影进 provider
  schema 的 `required`，executor 在 Hook/权限之前集中读取、归一化并从执行入参摘掉（MCP server 与内置
  zod schema 都看不到它），归一化后的值写进既有 `ToolCallStarted` 载荷的 `intent` 字段。能力判据
  `isToolIntentRequired` 仍是新工具「该不该声明」的唯一依据，由契约测试守住。
- **0.4 超预算拒收（Wave 3.7 对照）**：以 [Context Economics §6](./context-economics.md) 为准。
  [结果序列化](../../apps/zcode-cli/packages/core/src/tool/executor/result-serialization.ts)对已定界文本、工具引用和官方 CUA 帧仍检查 token 预算；
  artifact 落盘后交给模型的是受控预览。拒收结果不代表工具未执行。

### 5.1 创建项目 Tier 2（2026-12-26）

已接入创建页的只读画像和本机新建成功后的显式启用。画像不等于创建授权；恢复、编辑、登记重试均不重放启用。只由所属 Host 写索引状态，不借当前远端页签的服务。
详见[仓库画像与创建后启用](./project-creation-repo-insights.md)、[目录确认](./project-creation-folder-confirmation.md)和[弹窗布局](./project-editor-dialog-ui.md)。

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

## 6. Wave 1（协作与展示）

| # | 进度与归属 | 验收边界 |
| --- | --- | --- |
| 1.1 | CLI Runtime 已有文件触碰索引与跨进程交换，非 Host 写锁（§6.2） | 两侧均修改且范围交叠才提示；无正文或 diff |
| 1.2 | 完成通知已接入子会话 Todo 快照与有界报告（§6.1） | 区分 parked、停止与真实终态；无可读文件不发指针 |
| 1.3 | 已有 [`await_members`](./subagent-await-members.md) 工具与 registry 读取路径 | 按调用限定成员，超时返回部分状态；等待不占成员所需的[共享叶子预算](./cli-tool-concurrency.md) |
| 1.4 | `⛔ 已退役`：旧的“只能等共享传输”判断不再适用；现行行为并入 Wave 2 的会话驻留专用路由 | 同一 Host 内 pane 复用不代替跨窗口 lease；接管另行裁决 |
| 1.5 | [请求级前缀指纹及 cacheObservation](../context-cache-hit-rate.md) 已接入 | 估算、未上报和实测零分开；压缩成功重置比较基线，不用汇总命中率推断本次 miss |
| 1.6 | [静态风险门](./tool-risk-reflect.md)已接入 | 高风险理由在 Hook 改写后、权限决策前检查，不增加第二次模型调用 |
| 1.7 | [数学转写与 `/resume` 预览](./tui-math-resume.md)已接入（§6.3） | 不支持的公式整体回退，预览只读；终端图片未实现 |

### 6.1 完成交接带车道快照（1.2 实现契约）

- **唯一事实源**：child 会话自己的 todo 列表，即 `SessionStorePort.readTodos({ sessionID })`；
  不新增第二套任务/车道存储。runner 通过新端口 `readChildSessionTodos` 读取，装配方
  （`runtime/methods/subagent.ts`）把它接到父 runtime 的 `sessionStore`。
- **时机**：[后台收尾](../../apps/zcode-cli/packages/core/src/subagent/runner-settlement.ts)的完成和失败分支均先为原登记认领报告写权，再等待读取子会话 Todo；读取失败只记 `warn` 并省略快照。写权认领不是终态提交，等待期间不得借用同号后继的登记。

  ```text
  原登记认领报告写权 → 读取 Todo → 写入并核对报告 → 复核原登记
    → 提交终态 → 同步尝试父队列通知 → 发布终态事件
  ```

  终态提交和尝试通知之间不得 `await`。登记换代、报告不可读与通知失败的边界见[团队收尾](./agent-team-runtime.md)及[成员等待](./subagent-await-members.md)。
- **通知形状**：`<task-notification>` 内新增 `<todo-progress completed="N" total="M">`，
  未完成项按 `- [in_progress|pending] 内容` 列出（最多 10 条、单条 120 字，超出记
  `<omitted>` 条数）。`completion-notification.ts` 把 `<result>` 正文连同截断提示限制在 4000 个字符内。
  仅 completed/failed 且有本次已验证、可用的报告路径时才允许文件指针；无路径或提示本身超长时只标记截断。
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

`MarkdownText` 只转写非代码区的完整公式；bootstrap 读取有限历史，CLI 透传预览，选择面板不访问会话库。没有可用的图片渲染入口时不画假图。转换子集、回退及验收统一见 [TUI 规格](./tui-math-resume.md)。

## 7. Wave 2（分项接入，中央执行与多端验收仍按 §4.1）

以下区分现有接线与各切片目标；不能据此认定后台保活、跨来源互斥或全部端到端场景已通过。跨端行为按[多端挂接](./multi-surface-attach.md)验收，兼容与校验见[共享线协议](./shared-wire-validation.md)。

**Wave 3.7 对照**：[本地中央执行服务](./local-central-service.md)定义进程就绪条件，[跨窗口接管](./cross-window-takeover.md)区分只读挂接与取得写权，[命令准入](./command-admission.md)定义命令裁决。[外部适配层](./external-api-control-plane.md)和 [Source 传输](./source-authority-reconnect.md)不是新的执行者；[会话执行恢复](./session-execution-recovery.md)与[团队登记和收尾](./agent-team-runtime.md)分别验收，不能代替 §4.1.1 的逐节点取消证据。

| 里程碑 | 当前实现入口 | 验收目标与未交付边界 | 状态 |
| --- | --- | --- | --- |
| 会话驻留与只读挂接（含 1.4） | Main 的 `sessionResidentHub.ts` / `sessionResidentRegistryStore.ts` 与 Host 的 [`session-resident/bridge.ts`](../../packages/desktop/src/host/session-resident/bridge.ts)、[`session-resident/owner-bridge.ts`](../../packages/desktop/src/host/session-resident/owner-bridge.ts) 已路由第二窗口读租约 | [会话驻留与挂接](./session-resident-attach.md)裁决读写交接和最后观察者离开；Main 不持有任务副本。旧“只能等共享传输”的判断不再适用 | 已接入；交错与实机验收仍是目标 |
| 本地执行根（Wave 3.1） | [本地服务组合](./local-runtime-composition.md)已有独立无窗 `UtilityProcess`，沿用 Main 的 `SessionResidentHub` 按执行环境登记，窗口 Host 经私有路由连接；不增第二份会话表 | 以本次 Main 驻留期为界：关闭最后一窗只断开窗口，正常排空由显式退出应用触发，更新及故障另走清理流程。不是跨应用存活的后台 daemon；并发冷开、全部关窗后重挂与退出排空仍须分项验收 | 已接入；边界场景仍是目标 |
| 执行环境与写权 | [`sourceSessionWrites.ts`](../../packages/services/src/zcode-agent/sourceSessionWrites.ts)已有独立写权裁决，连接到执行根不授予写权 | [Source 写权](./source-session-write-ownership.md)、[远端重连](./remote-source-authority-reconnect.md)分管来源、连接换代与未知结果；同路径不证明同来源 | 已接入；远端交错仍是目标 |
| Journal 与恢复 | CLI adapters 的 [`storage/session-store/journal/index.ts`](../../apps/zcode-cli/packages/adapters/src/storage/session-store/journal/index.ts) 与 [`recovery-checkpoint.ts`](../../apps/zcode-cli/packages/adapters/src/storage/session-store/recovery-checkpoint.ts)已有日志与恢复入口 | [事务投影与恢复水位](./session-journal-persistence.md)：查询读 SQLite 投影，恢复不重发输入、不重做外部副作用；日志序号不是协议水位 | 已接入；恢复验收仍是目标 |
| 跨平台产物 | [打包规格](./cross-platform-packaging.md)已有 macOS / Linux 格式、条件签名和本地更新元数据入口 | 手动工作流不签名、不发布；真机签名、公证与双通道自动更新不是已交付结论 | 部分实现；发布验收是目标 |
| 稳定外部 API | `packages/server/src/external-api/`已有 HTTP、stdio、dispatcher 和订阅入口 | [API 专项合同](./stable-external-api.md)限定能力、权限与未接入范围；传输可用不等于新建独立会话权威 | 入口已接入；完整兼容验收是目标 |

## 8. 明确不做

- 不引入 jcode 的 Rust daemon/TUI 代码；只借协议语义与架构。
- 不复用 `vendor/form-mermaid`（许可限制）。
- 不做 self-dev 自改二进制热重载（与 Electron 签名/更新/审计冲突）。
- 不退化 hooks 信任模型；不把 worktree 交给模型。
- 不删索引、不做 `search_text`（基准未过：本仓库 rg 150–200ms vs trigram 73–84ms，2 字失效）。
- 不按“每会话一张卡”复制控制面板；不新增第二套轮询。

## 9. 执行与回滚

- 回滚以独立变更和可定位的提交为单位；立项 tag 不等于每个后续里程碑均已打标。涉及持久化、写权与重放时，先核对专项兼容和回滚条件，不能把回退代码当作恢复用户数据。
- 本地仅零依赖静态守卫；类型、Lint、架构、测试与构建以 [Verify 分工](../ci/verify-gate.md) 为准。未执行的多端、真机与签名验收单列，不由源码、历史数据或静态结果替代。

## 10. 参考

- jcode：[上游 README](https://github.com/1jehuang/jcode)，外部对照材料见 §2.3。
- Prompt caching：[Claude docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)、
  [Earendil](https://earendil.com/posts/prompt-caching/)、[arXiv 2601.06007](https://arxiv.org/html/2601.06007v2)
- Compaction：[Pydantic](https://pydantic.dev/docs/ai/harness/compaction/)、
  [Context Compaction Theory](https://arxiv.org/html/2608.01326v1)
- Daemon 会话：[hydra-acp](https://github.com/smagnuso/hydra-acp)、[agentd](https://agentd.dev/docs/coding-agent/)、
  [Cline hub-spoke](https://docs.cline.bot/sdk/architecture/hub-spoke)
- 并发冲突：[CoAgent](https://arxiv.org/html/2606.15376v1)、
  [Multi-Agent Concurrency Control](https://tacnode.io/post/multi-agent-concurrency-control)

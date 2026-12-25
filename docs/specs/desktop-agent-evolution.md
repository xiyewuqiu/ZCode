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
- **索引可说“不知道”**：未启用/未就绪/被截断/语言不支持/真没有，五态可区分；
  默认关闭、按项目启用（`docs/specs/code-index-v3.md`）。
- **单一管理入口**：索引、模型、增强器、插件都只有一个页面/一个状态源；
  禁止按会话/按卡片复制控制面板。
- **无静默降级**：任何降级必须进状态与 UI，不得只在日志里。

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
- **创建后启用索引**：本机创建可勾选，保存成功后 fire-and-forget 调用既有 `contextService.enableIndex`；
  失败不影响创建结果与关闭。索引管理页仍是唯一开关/删除入口。
- 规格：`docs/specs/project-creation-repo-insights.md`。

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
- **已知边界**：索引是**进程内**的，覆盖父/子 agent 与并行子 agent；桌面两个窗口各自一个 CLI
  进程时看不到对方。跨进程需要 Host 侧注册表（本项未实现，见 §7 Wave 2 会话常驻）。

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

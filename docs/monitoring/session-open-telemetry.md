# Session 首次打开 ARMS 埋点

> **口径区分（2026-12-26）**：下文 ARMS 逻辑打开是目标合同，不能据此认定当前构建已有 ARMS 上报。
> [Desktop Renderer 本地采样](../performance/startup-stages.md#6-desktop-renderer-本地采样) 的 `sessionAttach` 只测实际 `subscribeConversationV4` 调用到 ACK 或拒绝；不包含 pane acquire、握手、首个投影应用或 paint，不能作为 `total_ms`。复用投影而不发 RPC 时没有新样本。只提取 ACK 中允许的分段，不上报 session、路径、正文或错误原文。

## Desktop Renderer 本地挂接生命周期

```text
文档观测器 → 每个 SDK 连接复用一个代理 → 前台实际调用 → 唯一在途令牌 → ACK / 失败 → 终态序号
                                             └→ 换代 / 过期 / 容量淘汰 / pagehide → 丢弃
```

- 窗口入口只消费一次消息。本地服务未准入时，同一 remote session 的候选端口只保留 Main 最后一次投递，换代关闭旧候选，释放消息按 session 与 attachment 精确匹配；不同 session 不合并。候选端口收到关闭事件即摘除，交付、撤销或卸载时解除候选监听。当前已登记的同代重复投递不重建连接，不重发 ready。新代仍由原 store 换绑并在登记后确认，不按路径去重。
- 同一物理连接内以 `workspaceIdentity?.trim() || workspacePath`、`remoteSessionId` 和会话区分目标。显式后台调用不参与。前台新调用替代同目标的旧在途观测；已结算后的真实重试仍是新 RPC。不会按可复用的订阅号合并，也不因重复读取或代理重装多记一次。
- 连接关闭或换绑、目标会话 `stopping` 或 `faulted`，作废对应在途观测。沿用 UI 订阅代际：`unavailable(N)` 立即作废旧请求；此后触发拉起的请求不因配套的 `available(N+1) → restarted(N+1)` 再次失效。没有先行失联的独立重启仍作废旧请求。每条物理连接最多暂存 64 个工作区最近一次运行代际，淘汰最早更新的记录；在此范围内，多监听收到同代号的重复运行通知只处理一次，旧代不回滚。兼容仅有 `workspaceKey` 的重启通知，按收到的先后配对，不推断进程号。代际只用于旁路判定，卸载即清空，不写入快照，不额外订阅。
- 文档最多保留 64 条在途观测，超量淘汰最早者；单条最多观察 5 分钟。挂接跟踪只为有在途请求的连接各保留一个关闭监听，文档共用一个按最早期限唤醒的计时器。清空或卸载即释放；计时器被节流时，结算回调仍按实际时钟判期。失效只释放观测，不取消业务 RPC、不补失败或超时耗时；未结算的观测不占终态序号。
- `durationMs` 从实际调用前到本地收到结果按单调时钟测量。基础 ACK 合法才记 `ack` 和 `snapshot` / `resume`；单独校验可选 `openTiming` v1，仅保留协议白名单中的耗时、行数与状态枚举，缺失或非法就省略，不从总耗时反推分项。仅 `cliProcessState=spawned` 允许记录 `cliBootstrapMs`；进程复用、会话冷暖、ACK 模式和窗口是否首载彼此独立。同步抛错、拒绝或无效 ACK 只记 `failed`，调用方仍收到原始 Promise 或异常。快照仅含这些信息、`local` / `remote` 和递增序号，不写日志、不发网络报告。

手工验收（待执行）：本地服务前先投 A、再投同 session 的 B、再释放 A，确认只登记 B，重复 B 不换代，另一 session 独立保留；同一连接并发多个目标时只装一个挂接关闭监听，最后一个结算后释放，跨连接只有一个到期计时器。覆盖同路径多远端、重复安装、重启后复用订阅号、新请求先完成、关闭后旧请求拒绝；无效 timing、无效 ACK、同步异常；长期不结算、连续超过 64 次挂接、重复读取和卸载后迟到回调均不重计或泄露正文及凭据。

重挂验收（待执行）：本地准入前关闭候选端口，确认不再登记；替换后旧端口关闭不移除新候选。旧订阅未决 → 多监听收到失联 → 新订阅拉起下一代 → 可用、重启及旧代失联交错 → 仅记新 ACK；独立重启、目标 `faulted` 之后的旧 ACK 均不入样，其他会话不受单会话失效影响。组合 `reused + cold`、`spawned + warm` 和缺失进程状态，确认不跨请求补启动耗时、不修改原 ACK。连续切换超过代际表容量的工作区，确认仅保留最近记录，换绑不复用旧连接状态。

## ARMS 目标

记录桌面端 Renderer 从 pane acquire 一个已有 session，到首个权威 snapshot 完成渲染并可以输入之间的关键耗时，区分 Renderer、Window Host、CLI runtime 和历史 session 恢复阶段。目标以 pane acquire 作为 Renderer 可观测起点；用户原始鼠标事件不在这条链路中。

本方案只增加两条 ARMS Custom Event：

- `perf_ui_session_open_start`：逻辑打开开始时上报一次，作为没有 result（崩溃、协议断开、永久卡住）样本的分母。
- `perf_ui_session_open_result`：成功、失败或超时结束时上报一次，`value` 为 `total_ms`。

不为每个阶段单独发送 ARMS 事件。阶段耗时在各进程本地用 monotonic clock 计算，通过 `v4/conversation/subscribe` 的 ACK 携带 CLI/Host timing；Renderer 在 result 事件中汇总。

## 产品边界

- 仅 Desktop `desktop-continuous` 安装真实 ARMS reporter；Web/mobile `web-remote-replayable` 不发送 ARMS。
- 只衡量已经存在的 session 被用户导航、恢复或分屏打开的过程。空草稿首发创建 session、草稿预热
  session 提升，以及 pending `createSession` 恢复成功都属于“新建 Task”，不得发送
  `perf_ui_session_open_start/result`。新建 Task 离开当前 pane 后再次被显式打开时，才按已有
  session 进入本指标。
- 只测一次用户逻辑打开，不把 subscribe retry、same-sub recovery 或 ACK 前后的重复帧当成新的打开。
- `open_kind` 区分 `cold`、`warm`、`keep_warm`：只有创建新 projection store 并发起本次 subscribe 的 `cold` 打开携带 Host/CLI/Renderer 首帧阶段 timing；`warm` 与 `keep_warm` 复用已有 projection store 时仍记录本次 `total_ms` 与 paint timing，但不得复用上一次 subscribe 的阶段耗时。
- session 内容、workspace path/identity、prompt、工具输入输出、MCP server 名称和 Skill 正文不得进入 ARMS。
- `MCP` 启动是 runtime 并行工作，不把 MCP 连接耗时加到 session 首屏总耗时；MCP 首次模型请求等待另有既有模型请求观测。
- `content_settled`（历史补拉、计划目录、懒加载资源完成）不是本指标终点；本指标终点是当前 store 已进入 `live`、目标 session 的首个 snapshot 已 paint 且 Composer 可交互。重连中的残留 snapshot 不能单独结束本次打开。

## 时间边界

```text
R0 pane acquire
  -> R1 acquire / subscribe 发起
  -> Host prepare
  -> CLI process bootstrap（仅新进程）
  -> CLI session restore / context / history / V4 projection
  -> initial frame ready / transport
  -> Renderer snapshot apply
  -> React commit
  -> paint + main-thread yield
R8 interactive_ready
```

`total_ms = R8 - R0`。跨进程不直接相减不同进程的绝对时间；Host/CLI 各自计算 duration，Renderer 计算从 pane acquire 开始的可感知耗时。

## ARMS 事件

### `perf_ui_session_open_start`

`group=ui_perf`，`value=1`。properties：

| 字段              | 取值                                            |
| ----------------- | ----------------------------------------------- |
| `session_open_id` | 本次逻辑打开的不透明关联 ID                     |
| `session_id`      | 当前 session ID，沿用现有 talk/session 关联策略 |
| `open_trigger`    | sidebar/search/deeplink/reload 等低基数桶       |
| `open_kind`       | `cold` / `warm` / `keep_warm`                   |
| `client_mode`     | `desktop-continuous`                            |

### `perf_ui_session_open_result`

`group=ui_perf`，`value=total_ms`。除 start 事件字段外，properties 允许：

| 字段                                                | 含义                                                                                                       |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `status`                                            | `success` / `failed` / `timeout`                                                                           |
| `error_phase` / `error_code`                        | 失败阶段和结构化 reason code                                                                               |
| `total_ms`                                          | pane acquire → interactive_ready                                                                           |
| `renderer_prepare_ms`                               | click → subscribe 发起                                                                                     |
| `host_prepare_ms`                                   | Host 收到请求 → CLI subscribe 请求发出                                                                     |
| `provider_registry_sync_ms`                         | 历史字段名；当前记录 Host 等待本 Environment Provider Registry readiness 的耗时，不表示跨 Environment 同步 |
| `task_meta_read_ms`                                 | Host 读取 session/task 元数据的耗时                                                                        |
| `cli_request_ms`                                    | Host 发起 CLI subscribe 请求 → 收到 CLI ACK                                                                |
| `cli_bootstrap_ms`                                  | 新 CLI 进程启动 → Protocol ready；复用进程为空                                                             |
| `cli_session_restore_ms`                            | CLI 接收 conversation subscribe → initial projection ready                                                 |
| `initial_frame_encode_ms`                           | CLI 构建首帧 wire projection → physical wire 编码完成                                                      |
| `initial_frame_transport_ms`                        | initial frame ready → Renderer 完整收到                                                                    |
| `renderer_snapshot_apply_ms`                        | frame 收到 → ProjectionStore apply 完成                                                                    |
| `react_render_ms`                                   | snapshot apply → React commit                                                                              |
| `paint_to_interactive_ms`                           | React commit → paint 后主线程 yield                                                                        |
| `cli_process_state`                                 | `spawned` / `reused`                                                                                       |
| `session_runtime_state`                             | `cold` / `warm`                                                                                            |
| `attempt_count`                                     | subscribe/retry 次数                                                                                       |
| `persisted_message_count`                           | 历史消息数量，只有数量不含正文                                                                             |
| `snapshot_row_count`                                | 首屏 projection row 数量                                                                                   |
| `snapshot_bytes`                                    | 首帧大小                                                                                                   |
| `plugin_count` / `skill_count` / `mcp_server_count` | 低基数数量                                                                                                 |

这些阶段存在并行关系，不要求 properties 中的阶段简单相加等于 `total_ms`；看板以 `total_ms` 为主，以阶段字段归因。

## CLI/Host 内部 timing

`openTiming` 只允许出现在 `v4/conversation/subscribe` ACK，不进入 sessions-index、workspace-config、resync 或 conversation snapshot：

- Host：`hostPrepareMs`、`providerRegistrySyncMs`、`taskMetaReadMs`、`cliRequestMs`；目标为映射到 ARMS result 的同名 snake_case 字段，不代表已发送。
- CLI：`cliSessionRestoreMs`（history-first 分支为 `historyReadyMs`）、`initialFrameEncodeMs`。`cliBootstrapMs` 由 Host 在新进程分支测量；这些字段以实际 ACK 为准，不将历史就绪解释为完整恢复。
- Renderer：`rendererPrepareMs`、`initialFrameTransportMs`、`rendererSnapshotApplyMs` 由 Renderer 本地 monotonic clock 计算，`reactRenderMs` 用 snapshot apply 到 React commit 的时间计算，再映射到 ARMS result。
- CLI 同时返回 `sessionRuntimeState` 和 `snapshotRowCount`；`cliProcessState` 由 Host 根据 runtime 是否复用补齐。
- `plugin/skill/memory/history` 的更细阶段不逐条发 ARMS；如果线上核心阶段异常，再通过已有 CLI/Host debug/trace 做第二层诊断，避免把每个 session 放大成多条事件。

Skill discovery 可以读取各个 `SKILL.md` 解析 metadata，但不会在 session open 阶段加载 Skill 正文到模型上下文。MCP 连接可以在 runtime 构造后并行启动，首个模型 turn 才等待工具注册。

## 去重、失败和采样

- `session_open_id` 在 Renderer 生成并贯穿本次逻辑打开；retry/recovery 复用同一 ID。
- start/result 事件都由 ARMS 观测旁路 fire-and-forget，不阻塞 UI 或 protocol。
- 桌面端 start/result 100% 上报；不新增逐阶段事件，不在 stream/delta 级别上报。
- 超过 session-open watchdog 的调用上报 `status=timeout`；进程崩溃、窗口销毁导致没有 result 时，可用 start/result 缺口估计未完成样本。
- 详细 `plugin/skill/memory/history/projection` 子阶段只进入现有 CLI/Host 结构化 debug/trace，不作为高频 ARMS 事件。

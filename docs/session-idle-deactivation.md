# CLI Session 混合常驻池

状态：**已确认，按本 spec 实现**

运行实例的统一状态、查询和变更接口见
[Session runtime 生命周期](../apps/zcode-cli/docs/design/v2/session-runtime-lifecycle.md)。
本文中的 protected/idle/LRU 分类只表达回收策略，不是第二套生命周期状态。

## 问题

每个物理 `zcode-cli app-server --stdio` 进程维护自己的常驻池。本机无项目工作区可[共享同一进程](shared-task-cli.md)，项目与远端按执行环境隔离。进程内每个已加载
session 都持有完整 `ZCodeApp`、内存事件库、MCP/runtime 接线和 V4 publisher。正常切换 task、
关闭 pane 或切 workspace 不会删除持久 session，因此同一 CLI 进程浏览过的 session 越多，
常驻内存越大。

session 池不跨进程，也不按 RSS 设置硬上限。**session 去激活不等于进程退出**；进程管理器只管本执行环境的物理 Worker，不能按观察者数量推算任务状态。以下补充[中央执行合同 §4.1](specs/desktop-agent-evolution.md#41-中央执行与多端接入的验收合同目标非验证记录)。

## Worker 启动、复用与退出

```text
workspaceIdentity?.trim() || workspacePath → 逻辑绑定 flight → 物理进程 flight
  → 同代 admission → POSIX spawn / Windows Job ready + started → 发布可复用 client
  → CLI reservation → CommandInbox → 运行与交互 → 提交、publisher 排空 → 释放执行租约
  → CLI session 池复核 → 只释放该 session

服务退出探测 / 控制面闲置 → manager.captureIdleProbe() → 每个 client 的 workspace/checkIdle
  → 全部明确 idle + 同批实例、同活动代次、无在途 → 调用方同步封入口后才可退出
显式进程重建 / 不可恢复协议关闭 → 先撤销旧代可用性 → 等进程树与诊断 → 按实例释放绑定
```

- 物理进程由 `ZCodeAgentProcessManager` 唯一持有，业务身份、worktree cwd 和连接归属不改。共享进程的不同工作区合并启动但分别发布 available；启动中的句柄只能用于监管。显式撤销后，迟到的分配、启动、退出和清理只能处理原实例，不能复活旧请求、删除新绑定或通知新订阅。启动失败释放未用绑定；已拉起的树若未确认清空须保留归属，重试核验成功后才可重新分配。显式服务退出要等启动取消和所有已接管进程结算，不因一个失败丢掉其他进程。
- 关闭观察面不等于显式重启或停止任务。主泳道不按闲置定时器销毁；请求超时只拒绝本次等待，不自动重发、不推断副作用结果，也不强杀同进程的其他任务。`plugin` / `mcp-status` 专用泳道的闲置定时器只触发探测，不是杀进程的依据。未收到 CLI 明确的空闲确认（含旧对端、超时、错误）或复核期间出现新工作，均保留 Worker；后续重新探测。
- `captureIdleProbe()` 同步取得 client 集合及 `isCurrent()` 复核函数。分配、启动、退休、清理、存储等待、业务操作中均不可判空；探测期间即使业务请求已完成、实例数量恢复原值，旧探测也失效。只读探测走 observation，不触发启动、空闲续期或连接淘汰。CLI 的 `SessionResidentPool.hasPendingOperations()` 包含无 sessionId 的进程租约和异步去激活；空闲查询本身不领租约。Host 快照只是并发防护，不替代 CLI 对预约、工作、交互、收尾和发布排空的判断，也不是跨进程写租约。

## 空闲探测、交接与并发回收（G39）

```text
workspace/checkIdle → 不领租约，仅读取全局及各原实例的工作 → 复核注册表和在途操作
session/releaseIdle → server 同步封目标 → 绑定原实例、执行轮和预留 → 只领进程租约
  → 删除屏障 / 历史存在性 → 同步复核 → lifecycle.dispose → 排空投影、执行和预留 → 复核回执
TTL / LRU → 原实例的空闲窗口 → 关闭闸门 → gateway 预检 → 最后复核窗口及借用 → dispose
```

- 三条路径共用 Core 的运行、排队、后台任务和权限事实，叠加交互登记及其未完写入、Gateway 的 Inbox、无独立 record 的子任务、事件提交和发布排空、record 收尾和生命周期预留。事件从原实例进入协议回调到投影交付完成之间也受保护。工作区生成只借用匹配的实例；成功、失败和取消都在实际模型调用退出时归还，不能永久阻塞探测。
- 探测不等待排空、不订阅、不续期。交接只豁免自己的一个请求和进程租约，不豁免同目标的其他借用、创建、去激活或未结算预留。静止的已绑定预留不是任务；归还中或归还失败不能确认空闲。跨异步屏障若换轮、换绑、增加工作或断线，旧交接撤退，不强停，也不借归还租约触发另一次回收。只读订阅仅阻止自动回收。
- 同一轮淘汰可并发关闭不同实例，不等前一个 close 才摘下一个。同步预检或回调重入产生工作、更新窗口、发起退出时放弃旧候选；LRU 依据实际剩余容量收手。目录释放先整批判忙，再按原实例同步复核、并发摘除，途中换代或新增工作不能误关后继或确认目录可删。

## 本次修复约束（F31）

本修复仍只改变 CLI bootstrap 的常驻池实现，不新增或替换 `SessionLifecycleController` 的生命周期接口。常驻池是唯一的容量策略 owner；生命周期 controller 仍是 session runtime 的状态与释放 owner，二者按下面的边界协作：

```text
sampler / request release
  → SessionResidentPool 取得同一批 fresh facts
  → 严格证明 persisted + 所有 busy owner=false + 无 operation lease
  → 挂 deactivation gate
  → SessionLifecycleController.dispose
  → 同步摘除 record / gateway runtime
  → await app.close + reservation/finalization settle
```

- `lastActivityAt` 不是 busy 证明。runtime work 变化通过**每个 record 一个**共享 residency listener 提升 observation revision；同一 record 的 pool、plugin reload 等消费者复用该 listener，释放 runtime 时统一注销。旧 observation、旧 `runtimeToken` 或旧 activity 证据不能命中新实例，不能让旧 TTL/LRU 关闭新代。
- busy 事实采用 fail-closed 语义：缺少 queue、approval、subscriber 或时间证明时不回收。排队命令、V4 approval/AskUserQuestion、`activeAbortController`、runtime owned work、protocol finalization 和 gateway publish/commit drain 任一在途都阻止回收；active lock 释放后，提交/快照/广播收尾仍由 finalization/command facts 保护。
- 去激活先关闭 runtime admission，再做同步摘除；新请求只能等待旧 deactivation gate 完成后走既有 cold resume，不能穿透半拆除 runtime。回收失败保留 lifecycle fault 隔离，不重复关闭旧句柄。
- pool 的 idle/LRU metadata 只保留 resident 或在途关闭/租约所需条目；record 释放时清理共享 listener 与 metadata，不以 sessionId 永久持有旧 runtime。
- `请求登记 → 等旧关闭闸门 → 持有租约 → 整组归还计数 → 逐个复核并通知 → rebalance`。同一请求去重，同一目标的重叠请求独立计数；归还幂等，最后一个观察者看到的进程与会话计数都已结清。查无实例的请求不留下 LRU 时间，即使其他进程租约一直未归还。
- LRU 使用当前 record 自己的 touch。启动关闭不等于摘除成功，预检以 rejected Promise 拒绝且原实例仍在册时不能虚减容量、丢掉最近使用时间或同轮再试；继续选择下一个合格候选。
- `readSessionBusyState` 和工作区探测只读执行事实，不创建 runtime 监听，订阅只保护自动回收。审批、队列或排空事实不明确时不允许自动回收、空闲交接或插件自动重载。生命周期通过 `runtimeToken(id)` 取得原 record；关闭跨过 await 或同步回调后再核对实例，不能摘除同 ID 新 record、清理它的投影或释放其预留。

## 产品合同

1. 每个 CLI 对满足安全条件的空闲 session 使用 `10 分钟` idle TTL；TTL 到期后无论当前
   resident 数量多少都回收。

2. 每个 CLI 同时使用 `highWater = 16`、`lowWater = 8` 的数量迟滞：超过高水位时不等待
   TTL，按 LRU 回收可安全冷恢复的 session，直到低水位或没有候选。
3. 正在运行、排队、等待交互、被订阅或有协议操作在途的 session 永不回收。“正在运行”不仅
   包含前台 turn 和 background task registry，还包含 runtime 自己拥有的 detached sidecar，以及
   协议层释放 active lock 后尚未完成的持久化、快照和广播收尾。若这些 session 本身已经超过
   高水位，允许常驻数继续超额。
4. idle TTL 从全部保护事实消失后开始；新的 session 操作或保护事实会重置计时。长时间后台
   work 完成后必须从完成通知 drain 结束时重新计时，不能沿用后台任务开始前的旧时间。
5. 回收后，session 的内存状态与“CLI 刚启动、该 session 从未加载”完全相同：
   `context.sessions` 无 record，持久 session 和 task index 保留。
6. 后续订阅/读取按既有 cold resume 恢复，不新增第二条恢复链路。
7. 回收是内部生命周期，不发送 `session.removed`，也不向 renderer 发送“已回收”业务通知。

高低水位因此是一个**安全优先的突发保护阀**，不是会中止任务或拒绝并发的硬限制。它与
`crossSessionUnlimitedConcurrency` 不冲突；TTL 则保证少量长期不用的 resident runtime 最终也会
释放。

## 状态与时序

```text
                        任一保护事实存在
                    ┌──────────────────────────┐
                    │ ACTIVE_PROTECTED         │
                    │ · runtime owned work     │
                    │   · active/queued        │
                    │   · task registry        │
                    │   · detached sidecar     │
                    │ · protocol finalization  │
                    │ · pending interaction    │
                    │ · subscriber             │
                    │ · protocol operation     │
                    │ · deferred draft         │
                    └────────────┬─────────────┘
                                 │ 保护事实全部消失
                                 v
                    ┌──────────────────────────┐
                    │ IDLE_WARM                 │
                    │ 记录 eligibleSinceAt      │
                    └───────┬──────────┬───────┘
                            │          │
                 idle>=10min│          │resident>16
                            │          │按 LRU 回收到 8
                            └────┬─────┘
                                 v
                    ┌──────────────────────────┐
                    │ DEACTIVATING             │
                    │ 同步二次校验并摘除 record │
                    │ 异步等待 app.close        │
                    └────────────┬─────────────┘
                                 v
                    ┌──────────────────────────┐
                    │ DEACTIVATED              │
                    │ 内存无 record，磁盘仍在   │
                    └────────────┬─────────────┘
                                 ├─ V4 subscribe/rows-range → cold READY flight
                                 └─ legacy resume           → legacy activation/snapshot
```

并发 session 可以超过目标：

```text
highWater = 16
lowWater = 8

18 个 session 都在运行/订阅中
  -> resident = 18
  -> 可回收 = 0
  -> 不终止任何任务，暂时保持 18

其中 12 个变为空闲
  -> 已超过 highWater，按 LRU 回收 10 个
  -> resident = 8

11 个最近使用且已退订的 session
  -> resident 未超过 highWater
  -> 10 分钟内继续保持热状态
  -> 各自 TTL 到期后回收，即使 resident 已少于 8
```

## 生命周期与释放矩阵

这里的“生命周期”只描述 session 在**当前 CLI 进程内是否常驻**，不改变磁盘 session、task index、
pin/archive/unread 等产品状态。pool 只会从 `IDLE_WARM` 发起回收；其他状态要么仍有 owner，要么已经
不在内存中。

| 生命周期           | 进入条件                                                      | 是否可由 pool 释放 | 新请求的行为                                                   |
| ------------------ | ------------------------------------------------------------- | ------------------ | -------------------------------------------------------------- |
| `DEACTIVATED`      | 当前 CLI 的 `context.sessions` 中没有 record                  | 已释放，无需再处理 | 走既有 cold resume，重建 app/runtime 并恢复持久历史            |
| `COLD_RESUMING`    | subscribe/query/resume 正在创建或恢复 record                  | 不可释放           | 复用/等待同一次恢复；operation lease 保护整个异步窗口          |
| `ACTIVE_PROTECTED` | 下表任一保护 owner 存在                                       | 不可释放           | 按原协议继续运行、排队或订阅                                   |
| `IDLE_WARM`        | record 已持久化，且所有保护 owner 都已释放                    | 可以成为候选       | 请求可直接复用热 record，并清除已有 `eligibleSinceAt`          |
| `DEACTIVATING`     | fresh 二次校验通过，record 已同步摘除，`app.close()` 尚未完成 | 正在释放，不可重复 | 等待 close settle，再走 cold resume；不会命中半拆除的旧 record |

`ACTIVE_PROTECTED` 不是一个单独布尔值，而是以下 owner 的并集：

| owner / 子生命周期      | 典型来源                                                             | 是否可释放 | 解除保护的准确边界                                         |
| ----------------------- | -------------------------------------------------------------------- | ---------- | ---------------------------------------------------------- |
| 前台/后台 turn          | prompt、模型流、tool await、compact、goal continuation               | 不可       | runner 的 runtime work 完成                                |
| runtime command         | queued prompt、terminal notification、command drain                  | 不可       | queue 为空且 drain 完成                                    |
| background task         | background Bash、subagent、Workflow、MCP monitor                     | 不可       | task registry 不再是 running，且其完成通知已经 drain       |
| detached sidecar        | session/goal title、MCP startup、notification ledger、goal heartbeat | 不可       | tracker 包裹的 Promise 连同 fallback 写入在 `finally` 释放 |
| memory work             | project-memory extraction、recall prefetch                           | 不可       | scheduler 无 pending/running，prefetch 已 settled          |
| protocol finalization   | command fact、ensure-model、snapshot、broadcast 收尾                 | 不可       | `residencyFinalizationCount` 归零                          |
| pending interaction     | permission、elicitation、AskUserQuestion                             | 不可       | 交互已应答、取消或关闭                                     |
| gateway command         | V4 command queue、in-flight/live inbox pin                           | 不可       | command 完成并解除 pin                                     |
| conversation subscriber | desktop continuous、mobile replayable 在线订阅                       | 不可       | unsubscribe 完成                                           |
| legacy subscriber       | 旧 `session/subscribe` replayable/bot stream                         | 不可       | 旧协议没有 unsubscribe，保守保护到 CLI 退出                |
| protocol operation      | subscribe hydration、rows query、resume、配置读写                    | 不可       | request dispatch 的 operation lease 释放                   |
| deferred draft          | 尚未立即持久化的 session record                                      | 不可       | 转为 immediate persistence；否则无法保证冷恢复等价         |

因此，判断方式不是“这个功能叫不叫后台任务”，而是“是否还有会读取或修改当前
record/runtime 的异步 owner”：

```text
存在任一 owner
  -> ACTIVE_PROTECTED
  -> 即使 resident > 16 也不能回收

所有 owner 已释放 + session 可从磁盘恢复
  -> IDLE_WARM
  -> idle TTL 到期，或 resident > 16 时按 LRU，才允许回收
```

### 用户操作与功能场景

| 场景                                             | 可否释放                               | 边界说明                                                                             |
| ------------------------------------------------ | -------------------------------------- | ------------------------------------------------------------------------------------ |
| 前台 prompt / 模型 streaming / 工具执行          | 不可                                   | active turn 或 runtime work 持有 owner                                               |
| background Bash / subagent / Workflow            | 运行中不可                             | 不能只看前台 turn；task terminal 且完成通知 drain 后才可能变为空闲                   |
| goal 长任务 / verifier / continuation            | 运行或收尾中不可                       | active/runtime 与 finalization 连续覆盖；paused/completed 且无 continuation 时可以   |
| compact / memory extraction / recall prefetch    | pending、running 或收尾中不可          | 全部 settled 后可以，不沿用工作开始前的旧 idle 时间                                  |
| browser use                                      | turn/tool await 或 cleanup 中不可      | 只保留空闲 browser 连接不构成永久 owner；session 回收时随 app/runtime 关闭           |
| MCP                                              | startup 或 monitor running 时不可      | server 已连接但空闲时可以；后续 cold resume 会重新建立连接                           |
| permission / AskUserQuestion                     | 不可                                   | 回收会丢失只存在内存里的交互状态                                                     |
| queued prompt / command inbox pin                | 不可                                   | 即使尚未开始模型调用也属于待执行工作                                                 |
| automation / 定时任务 / off-peak 闲时任务        | 本次触发运行时不可；仅有未来定义时可以 | 触发后必须进入 prompt runner 的统一 owner 链；持久的未来调度定义不应永久 pin session |
| renderer 可见 pane / mobile 在线订阅             | 不可                                   | subscriber 是保护 owner                                                              |
| renderer pane 已关闭并完成 keep-warm/unsubscribe | 可以                                   | renderer projection 已先释放，CLI 才开始自己的 idle TTL                              |
| SSH / WSL / Docker session                       | 与本地规则相同                         | 判断发生在实际承载 session 的远端 CLI；网络连接或 workspace 类型本身不是额外特判     |
| 已完成的历史后台任务                             | 可以                                   | task index / 持久历史仍保留，但 terminal 历史本身不占 runtime owner                  |

对所有“可以”仍需满足下一节的全部权威保护事实，并在真正摘除 record 前同步二次校验。任何新请求、
新订阅或新 owner 都会把 `IDLE_WARM` 重新推进到 `ACTIVE_PROTECTED`，同时重置 idle TTL。

## 权威保护事实

只有以下条件**全部满足**时 session 才可回收：

| 条件                              | 权威来源                                  | 原因                                                                                    |
| --------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------- |
| 已持久化                          | `record.persistence === "immediate"`      | deferred draft 回收后无法冷恢复                                                         |
| runtime 无 owned work             | `AgentRuntime.hasResidencyBlockingWork()` | 聚合 active/queued turn、task registry、detached sidecar 和待完成的 memory work         |
| 无协议收尾 work                   | `record.residencyFinalizationCount === 0` | active lock 必须先释放才能进入 ready，但持久化、快照和广播完成前仍需要原 record/runtime |
| 无预留、无发布积压                | lifecycle / gateway → 阻塞工作事实        | `ready` 及无观察者均不能证明旧命令已提交、publisher 已排空                             |
| 无 pending interaction            | `V4InteractionRegistry`                   | permission / AskUserQuestion 等仅在当前进程内存中                                       |
| V4 command queue / inbox pin 为空 | `ConversationV4Gateway`                   | gateway queue、in-flight/live command 是当前进程运行态                                  |
| conversation 无订阅者             | `ConversationTopicPublisher`              | desktop continuous 与 mobile replayable 的在线消费者都受保护                            |
| 无 legacy stream 订阅             | `record.legacyStreamSubscribed`           | 旧 replayable/bot 流没有 unsubscribe RPC，只能保守保活到 CLI 退出                       |
| 无协议请求在途                    | `SessionResidentPool` operation lease     | subscribe hydration、rows query、resume、配置写入等 await 窗口不能被回收                |

`record.activeAbortController` 不是完整的 runtime busy 事实，不能单独用于回收判定。
`record.deliveryKind` 也不是 legacy subscription lease：`session/read` 等读取路径会写入它。兼容层只在
真正 `session/subscribe` 时写 `legacyStreamSubscribed`，避免普通读取永久豁免；旧协议因没有
unsubscribe，被标记的 stream 作为保护项可令 resident 暂时超过目标。

runtime 的权威查询必须覆盖它所拥有且会触碰 session/runtime 状态的全部异步工作：

```text
AgentRuntime.hasResidencyBlockingWork()
  = active turn / turn-start reservation
  || runtime command queue / drain
  || task registry 中 running background Bash / Agent / Workflow / MCP monitor
  || detached session title / goal title 生成与 fallback 持久化
  || MCP startup
  || detached background-notification ledger write / goal heartbeat
  || project-memory extraction schedule / drain
  || 尚未 settled 的 project-memory recall prefetch
```

detached sidecar 在同步启动时登记计数，在 Promise 的 `finally` 中释放；不能靠事后扫描 Promise，
也不能只保护真正的模型调用而遗漏 fallback 写入。这样无论成功、失败还是 abort，计数都不会泄漏。

协议层的 ready 边界需要独立 finalization lease：

```text
background prompt / compact / goal continuation
  -> acquire record finalization lease
  -> 执行模型/runtime work（activeAbortController 同时存在）
  -> clear activeAbortController       # 允许下一条输入通过 admission
  -> 持久 command fact / ensure model / snapshot / broadcast
  -> release record finalization lease
  -> 才可能进入 IDLE_WARM
```

finalization lease 不能用延迟释放 `activeAbortController` 代替，否则 queued input 会在 ready 边界
误判旧 turn 仍活跃。legacy 与 V4 background 路径必须复用同一个计数协议。

场景映射遵循同一 owner 规则，不再各自增加 pool 特判：

- automation、定时任务、off-peak/闲时任务最终都进入 prompt runner；运行期由 active/runtime
  事实保护，ready 收尾由 protocol finalization lease 保护；
- background Bash、subagent、Workflow、MCP monitor 以 task registry 为权威，terminal
  notification 入 runtime queue 后继续由 queue/drain 与 detached ledger write 保护；
- browser use 在 turn/tool await 期间属于 active work，turn/session browser cleanup 仍在 runner
  Promise 内；用户只保留一个空闲 browser session 不等于“任务仍在运行”，允许正常冷回收并关闭；
- MCP server 连接本身不是永久 pin；只有 startup 或 registry 中仍在 running 的 MCP monitor
  阻止回收，已就绪且无任务时允许冷启动重建；
- goal verifier/continuation 和长时间压缩沿用 active/runtime 事实，释放 ready lock 后再由
  finalization lease 兜住；
- SSH/WSL/Docker 仍在实际远端 CLI 内执行同一判断，workspace identity 与冷恢复边界不变。

协议请求使用进程级 operation lease，并同时记录命中的 sessionId：

```text
request admitted
  -> acquire operation lease
  -> 若该 session 正在 DEACTIVATING，等待 close 完成
  -> dispatch / hydrate / mutate / query
  -> release lease + touch LRU
  -> rebalance
```

进程级 lease 的含义是：任一协议请求的异步执行片内不启动回收。这也覆盖会遍历多个 session 的
workspace 配置同步，避免只给显式 `{sessionId}` 请求加锁后仍留下全局操作竞态。运行中的异步任务
则由 runtime/background 权威事实继续保护。

## TTL、LRU 与触发

- `eligibleSinceAt` 只在保护事实明确全部为否且持久化已确认时建立；重新 touch、再次受保护、`lastActivityAt` 变化或 `runtimeToken`（本地 record 引用）更换均使旧窗口失效。未提供完整安全事实不能回收。TTL 与 LRU 执行前均核对原窗口及全局操作数，不能拿旧候选关闭刚复用或替换的实例。
- 调用宿主去激活之前同步登记关闭闸门，避免 unsubscribe 等同步回调中重入的新请求穿透。关闭失败由生命周期 owner 隔离，pool 只释放自己的闸门；同一轮不对失败候选重复发起关闭。
- TTL 到期候选无视当前 resident 数量，执行前仍须重读安全事实。
- 高水位回收以 `lastUsedAt = max(record.updatedAt, pool.lastTouchedAt)` 做 LRU 排序。
- 一次 rebalance 先回收 TTL 到期项，再用剩余 resident 数判断是否超过 highWater；超过时回收到
  lowWater 或没有候选。
- 每个协议请求结束后触发一次 rebalance，使 create/resume/unsubscribe 后及时更新计时或收敛。
- 既有 process resource sampler 每 60 秒兜底，不新增 per-session 定时器；因此 10 分钟 TTL 的
  实际回收窗口是成为 eligible 后约 10～11 分钟。
- 默认参数是代码常量，测试可注入较小值与时钟；本期不新增环境变量或用户设置，也不读取 RSS
  做回收决策。
- server 装配层的兼容字段 `sessionResidentTargetCount` 只覆盖 low-water；未显式提供
  `highWaterCount` 时仍从默认 high-water 解析，不能把 legacy low-water 同时写入两端而塌掉迟滞
  窗口。若只覆盖 `targetCount` 且它高于默认 high-water，装配层必须解析出不低于 target 的有效
  high-water，不能让 Agent CLI 在构造期因默认值组合抛错；显式传入的非法 high/target 组合仍由
  pool 校验拒绝。

## 回收执行面

回收和显式 close/delete 都会释放 runtime，但产品语义不同：

```text
resident eviction
  -> gateway.assertSessionRuntimeDeactivatable() # 纯校验；失败时不得产生副作用
  -> record.unsubscribe()
  -> gateway.deactivateSession()   # 清 publisher/cache/inbox，不发 session.removed
  -> context.sessions.delete()
  -> await app.close()

explicit close/delete
  -> gateway.disposeSession()      # 保持既有 removal 语义
```

纯安全校验必须位于第一个副作用之前；校验拒绝时，record、runtime event subscription 和 gateway
运行态全部保持可用。校验通过后的 `unsubscribe`、gateway 清理和 `sessions.delete` 在同一个同步
执行片中完成。新请求要么先取得 operation lease 而阻止回收，要么看到 DEACTIVATING 并等待，
释放成功后走 cold resume；不会命中半拆除 record。`app.close()` 属于摘除后的异步收尾，失败后
生命周期 owner 保留 faulted，禁止冷恢复创建替代实例；pool 记录错误并继续其他候选。

## Renderer 内存边界

renderer 不镜像 CLI 常驻池，也不接收回收通知。它已有独立的 projection cache 生命周期：

```text
pane 关闭/切走
  -> release SessionDataLayer pane lease
  -> keep-warm 30s
  -> unsubscribe conversation
  -> ConversationProjectionStore.close()
  -> 从 SessionDataLayer 删除该 topic store
  -> CLI 观察到 subscriber=0
  -> 进入 CLI 10 分钟 idle TTL；突发超过 highWater 时也可参与 LRU
```

如果 renderer 仍持有需要实时更新的重 projection，它就仍有 subscription，CLI 不会回收；如果 CLI
已经可以回收，renderer 的重 projection 已按自身生命周期释放。额外的“CLI 已回收”通知会把内部缓存
策略泄漏到 UI，并可能与刚完成的重订阅发生旧通知清新状态的代际竞态，因此禁止作为业务协议。

task list membership、pin/archive/unread、workspace identity 等 shell 状态继续由 task sqlite index
和 renderer 轻量状态持有；回收不得删除它们。

## 多端与远端边界

- Desktop 保持 `desktop-continuous`。可见 pane 的 subscription 保护 session。
- Mobile/Web remote 保持 `web-remote-replayable`。V4 subscription 在场时保护 session，释放后若
  eligible 才允许回收；当前仍走旧 `session/subscribe` 的 replayable/bot stream 因协议没有
  unsubscribe，保守保护到 CLI 退出。两条兼容路径都不改变既有 snapshot/gap/cold-resume。
- 手机仍 attach 到桌面窗口现有 shared host；不新增独立 runtime。
- pool 位于实际运行 session 的 CLI 进程。SSH/WSL/Docker workspace 的 pool 在对应远端 CLI，
  不下沉到 relay、desktop main 或 host。
- 本功能按 sessionId 管理生命周期，不新增 workspace key；现有身份隔离继续使用
  `workspaceIdentity?.trim() || workspacePath`。

## 验收

focused 测试必须证明：

1. eligible 首次出现只开始 TTL，TTL 到期后即使 resident 少于 lowWater 也回收；
2. touch 或保护事实重新出现会重置 TTL，后台 work 完成后从新 idle 窗口开始；
3. 等于 highWater 不回收，超过 highWater 时按 LRU 回收到 lowWater；
4. 所有 session 都受保护时允许超过 highWater；
5. active/queued runtime、后台 Bash/Agent/Workflow、detached title/MCP/memory sidecar、协议
   finalization、pending interaction、gateway queue、subscriber、legacy stream、operation lease、
   deferred draft 各自能独立阻止回收；
6. TTL 与 high-water 同轮命中不会重复关闭，候选事实变化时执行前会跳过；
7. 回收不产生 `session.removed`；
8. 回收后重新订阅会创建新 app，并恢复真实历史 rows，而不只是返回 snapshot 外壳；
9. `app.close()` 未完成时，同 session 的新请求等待后冷恢复；
10. desktop continuous 与 mobile replayable 不共享恢复状态，remote identity 语义不变；
11. renderer 的既有 last-pane lease 测试继续证明 store close、unsubscribe 和 cache 删除。
12. 去激活会清除该 session 的 `CommandInbox` settled LRU/admission 序号；in-flight/live pin
    在解除前阻止回收。
13. legacy 与 V4 的 background prompt/compact/goal continuation 在释放 active lock 后、完成
    state mutation 收尾前仍不可回收。

14. 无观察者且 TTL、高水位同时满足时，发布尚未排空或事实缺失仍保活；两次采样间发生新活动、同 ID 实例替换、摘除同步重入与关闭失败均不穿透闸门或重复关闭。
15. runtime residency observation revision 变化会使旧 busy/idle 证明失效；排队命令、审批交互、protocol finalization 各自单独阻止去激活。
16. 同一 record 的 pool/plugin reload 共享一个底层 residency listener；record 释放时注销 listener，旧闭包和旧 runtime metadata 不再保留。
17. 去激活先关闭 runtime admission，再同步摘除；去激活完成前同 session 请求等待同一 gate，生命周期接口和 cold resume 链路不变。

Worker 可重复验收（非已执行记录）：

1. 在项目归属读取、Windows Job ready/start 与 POSIX spawn 各阶段并发获取同一逻辑/共享工作区；只发布一个成功实例，启动期间 existing-only 和空闲探测不借出 client。途中显式撤销再打开，旧等待失败、新请求不得命中旧树。
2. 命令解析拒绝、无效可执行文件、启动取消、清理失败后再请求；未确认清空不建立第二棵树。切换共享/独立归属后投递旧退出、旧清理，确认新绑定及订阅不受影响。多 Worker 退出中一棵失败仍等待其他树结算。
3. 主泳道 RPC 过期、无窗口仍在等待审批、控制面闲置时 CLI 报忙/超时、探测期间启动又结束新请求，均不回收。所有 Worker 明确空闲且最后同步复核通过才允许退出；同路径不同远端相互隔离。

本期不新增 conversation GUI E2E。容量、竞态与冷恢复由 CLI/core focused 测试覆盖；renderer 内存生命周期沿用既有验收场景。

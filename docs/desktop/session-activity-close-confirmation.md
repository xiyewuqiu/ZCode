# 桌面窗口、后台工作与退出确认

## 范围

窗口是观察者，**关窗不等于退出服务**。本条落实[中央执行与多端接入合同](../specs/desktop-agent-evolution.md#41-中央执行与多端接入的验收合同目标非验证记录)，适用于桌面本机 Host；不把独立 Source Server 的任务当成本机任务，也不改变 CLI 的停止命令。

| 入口 | 窗口 / Host 结果 |
| --- | --- |
| Windows 已启用关闭到托盘且托盘可用 | 仅隐藏窗口，保留端口和 Host；托盘打开复用原窗口。托盘不可用时走真正关窗，不能隐藏失联。 |
| 关闭任一窗口（含最后一个） | 只确认该窗口的 worktree、数据目录迁移等不可恢复事项。真正 `closed` 才摘除观察者；无只读订阅也须等待本代窗口 Host 的空闲握手。即使所有窗口 Host 均已回收，只要无窗执行根仍登记，Main 就继续驻留，允许再次打开应用重连。 |
| reload / Renderer 崩溃 | 旧端口随连接关闭；再次 `dom-ready` 为同一存活 Host 挂接新端口，不因尚无 PID、投递失败或远端重连失败而杀进程、重发命令或并行创建第二个执行者。真实进程退出后才能正常冷建。 |
| 托盘打开、再次启动、激活 | 通过主窗口协调器单飞创建或唤起；优先复用可重绑的保留 Host，撤销该代探测并恢复路由。接管握手阻止重绑时跳过该 Host，不能销毁它。 |
| 托盘退出、系统/菜单显式退出 | 生产环境有活动会话或尚未确认空闲的后台 Host 时，原生确认默认取消。取消不停止任务、不保留显式退出标记；确认才进入原有退出屏障，覆盖已绑定、保留和清理中的 Host。显式退出不等于向某个会话发送停止。 |

## 显示计数与空闲证明

每个 session 最多计一次，条件为 `phase` 是 `prewarming`/`running`、`hasBackgroundWork` 为 true，
或 `hasCompactWork` 为 true。后台子 Agent、后台 Bash、工作流沿用 session 的后台工作摘要；
独立 compact 从 `activeWorks` 派生。该计数用于展示，**不是回收许可**。排队、待交互、后台执行、准入中、持久化及发布排空未完成都要保活，即使计数为零。独立终端、未来的自动任务不据此计为运行会话。

## 窗口、页面与端口的交接

`primaryWindowCoordinator` 只从主业务窗口中选取可用窗口。重开请求先登记单飞，再执行可能重入的窗口操作或解析启动目录；优先唤起健康窗口，只有崩溃窗口时原窗 reload，加载中不重复刷新。不为恢复页面而 destroy 窗口、切换执行归属或自动重启应用。用户明确选择[崩溃重启](crash-restart.md)仍走原入口。创建前复核退出门禁和现有窗口；单飞结束先清除在途标记，再由 `onCreateSettled` 通知 Main 复核无窗退出，失败也须结算。

```text
重开 → Main.tryAdoptRetainedHostForWindow 物理窗口绑定与 Hub 路由同步提交，撤销旧探测
  → lifecycle 发布 webContents.id → child 映射；已拒绝的候选保留原归属
  → 当前主文档 dom-ready + 已登记 child（两者顺序不限）
    → AttachServicePort(attachmentId, desktop-continuous) → 向本页移交另一端 → 远端观察重挂
主文档 did-navigate 提交 / render-process-gone / destroyed → 失效本页 → 只 Detach 本 attachmentId
窗口 closed → 取消环境等待，摘本地与远端观察端口 → Main 裁决保留 → 只删仍指向该 child 的窗口映射
```

- 环境准备属于窗口而非旧页面。保留 Host 无需等待；已用保留 Host 时取消冷建等待。迟到的预热、旧页弹窗响应、端口交付及清理回调不能覆盖后继页面、触发额外 reload 或撤销新端口。拦截的导航、页内跳转及托盘隐藏不摘端口；隐藏时 reload 不自行弹回前台。
- `fork → 进程登记与 exit 监听 → Hub / 总线登记 → InitLocal → 独立交付观察端口`。窗口表只是可撤销的投递地址，不是存活清单；不以 PID、窗口映射丢失或 Hub 拒绝摘窗作为处置许可。未提交初始化的创建失败只清理本次 fork。已提交的 Host 即使暂时无页也由进程注册表监管到真实 exit。各主窗口独占各自的连接，不复用其他活窗的写端口。
- 原生页面能力随本次端口交付而生，主文档失效即撤销导航、焦点及页面投递资格；晚到回调复核页面实例。原内置浏览器身份不跟随 Host 迁移。崩溃页不得在关窗、退出确认或恢复已开始时再触发紧急重启；激活与关窗相撞时等 `closed` 或取消卸载，再选定窗口。
- 一次物理挂接只使用一个新 `attachmentId`。未交付的端点由 Main 关闭，已交给 Host 的端点按该 ID 显式撤销。远端重挂/回收异常单独记录，不能影响本地观察或跳过后台保留。只有真正 `closed` 才通知 Main 摘窗，不从页面事件推断执行状态。

## 物理进程分配边界

本机单个启动目标同时保留在 `workspacePath` / `workspaceIdentity`。登记后由 Hub 在发送 `InitLocal` 前同步裁决推测性预热：重复者使用协议已有的 `agentWarmupTargets: []`，存储准备仍使用工作目录。它不能取消实际业务请求、替代真实 `initializeWorkspace` 结果或产生写权。仅 `AttachServicePort` 能建立可撤销的页面端口，重复初始化不能改写语言、桥或服务。桌面 PTY 随原物理端口关闭，手机沿用页面 owner；等待远端的端口须复核原页面。原生回执、取消号、订阅事件仅命中原端口。探测期间即便收尾工作在同一轮内开始又结束，也要重新取证。

一次主窗申请先复核该窗在 Hub 已登记的进程与原生绑定，再按工作区身份优先尝试可独占重绑的 detached 进程；仅在没有可复用者时才取冷建环境、fork。环境返回后重复同一裁决。窗口映射缺失、撤销或物理绑定失败不授权替代 fork；显式接管占用的候选不可抢占。最后窗口关闭和重开交错时，重开在途先阻止消费空闲证明，再以实际 `closed` 或取消卸载结果选择复用路径。

修复原因（2026-12-27）：[本地执行组合根 §3.1](../specs/local-runtime-composition.md#31-启动)与 Main 的 `maybeQuitAfterLastWindowClosed` 都将无窗执行根和窗口 Host 分开管理；窗口空闲证明不授权退出执行根。

并存窗口仍各有原生 Host、启动回执、实时总线身份、终端、浏览器与远端 registry；Main 从 Hub 按本机执行环境发现或登记独立无窗 `UtilityProcess`，首窗和后续窗口 Host 均通过各自的私有端口接入，不把执行根重绑为窗口。窗口 Host 摘窗后按原代探测与回收；重开时可复用保留的窗口 Host，或由新窗口 Host 接入原执行根。Main 探测前、回收提交前都核对实时总线在途工作，新投递先按原 child 撤探测再发。验收同时核对两窗初始化和新建不同会话命中同一执行服务、关任一窗另窗仍能工作、原生权限和写租约不串用、显式退出等待窗口 Host 和执行根清理。

## 状态与生命周期

CLI 是执行事实 owner；Host 在本机探测期间封写，汇总执行者及在途工作。`ready`、缺失的初始零计数、RPC 结束、不可用、超时、错误和旧回执均不证明空闲。Main 只保存进程、窗口、探测关联和退出提示所需聚合数，不存会话投影、队列或业务租约副本。Hub 持有 owner/lease、接管与是否可摘除的路由判断。

```text
CLI sessions-index → Host syncer → AgentRunningTaskCountChanged → Main 计数/唤醒复核
window.closed → Hub.detachHostWindowIfRetained(webContents.id, true)  # 本代尚未确认空闲
  → Main 保留 child + hostId → Hub.beginHostIdleProbe(hostId, child)
    ├─ 有读路由、退订或接管在途 → 等最后路由结算后重询
    └─ 可探测 → ProbeHostIdle(requestId) → Host 封写并询问 CLI
         ├─ 新读路由 → onRetainedHostRouted 撤销探测 → 再投递订阅
         ├─ HostIdleResult(false) / 不确定 → 保留；事实变化或限频重询，不按时长回收
         └─ 该 child + 当前摘窗代 requestId 的 HostIdleResult(true)
              → Hub.setHostWorkPending(hostId, false)
                ├─ 同步 onRetainedHostIdle（无 lease/接管阻塞） → Dispose → exit 清理
                └─ 未立即回收 → CancelHostIdleProbe(requestId) 解封，不缓存空闲证明
                     → 最后 lease/接管阻塞消失 → 标记 pending=true → 重新探测
重绑成功 → 撤销本代在途探测 → AttachServicePort → 复用同一 Host、实时路由与租约
真实 exit / 显式退出 → 失效在途探测和重询，不让旧回执影响新窗口或下一代
```

探测发送异常视作投递未知，必须按原 ID 撤销；撤销失败保留该 ID 限频重试，不重绑、不派发、不因失败另建替代执行者。重开在途、路由恢复、后台唤醒或活动事实改变时不能消费旧证明。计时器和撤销回调同时复核 child、摘窗代及本次请求，不能清理后继。只有已确认空闲后的进程清理或显式退出屏障可使用原退出预算；探测重试不是强杀倒计时。

```text
无窗复核 → 已登记执行根仍在 → Main 驻留，重开走原执行根
         → 无执行根、无保留或绑定的窗口 Host、无重开、无确认框 → 普通退出屏障
显式退出 → 生产环境活动会话 / 没有可用观察页的执行进程 / 既有阻塞事项 → 默认取消
  ├─ 取消 / 弹窗异常 → 不改关窗策略，不撤销探测，不触发清理
  └─ 通过 → 同步关闭创建和派发入口、冻结归属、废弃探测 → 单飞清理所有登记进程（包括处置中）
```

桌面继续使用 `desktop-continuous`，不修改 `web-remote-replayable`、远端身份或独立 Source 的生命周期。

本次接通经本机窗口 Host 访问独立执行根的 v4 session；独立 SSH/WSL/Docker Source 上的任务不因退出本机
而停止，其退出计数转发不在此次接线范围。更新窗口、退出登录等既有活动数消费者会读到同一结果，
不重新设计其确认和重启入口。

## 验收

- SAC01：前台运行时退出弹确认，取消后窗口和任务存活；结束后活动数归零。
- SAC02：父回合已结束、后台 Bash/子 Agent/工作流仍运行，仍计一个活动 session；后台结束归零。
- SAC03：终态 phase 下独立 compact 开始/结束使活动数 0→1→0，其他 activeWorks 不计入。
- SAC04：snapshot/delta/remove、同代恢复、CLI 退出/换代、旧帧与 dispose 不漏计、不重复、不复活。
- SAC05：只存在排队输入或阻塞交互时，不用展示计数判空；旧 CLI 缺 compact 字段仍可解析。
- SAC06：关掉最后一个窗口、无只读 lease，队列/审批/后台工作/收尾仍在；Main 和原 Host 存活。一次未知或探测失败不触发 Dispose；排空确认后只回收一次。
- SAC07：无窗重开复用原 Host，旧 idle 不关新窗，再关窗重新握手。沿用 SRA01/03 的只读/可写 reload 和 BGV01 的无人观察输出断言；另需在环境等待中提交导航、崩溃后并发激活、连续刷新并晚到旧页重试响应、分别在两端投递失败及远端重挂失败时，核对只有当前页面的端口存活，原 Host、会话和在途命令不变。
- SAC08：只读路由或退订在途时不启动探测；新读路由到达时先撤销在途探测。此后开始新工作并释放最后 lease，必须重新询问，不能直接回收或误丢后台工作。接管握手拒绝重绑不得销毁 owner。
- SAC09：托盘隐藏不摘窗，隐藏中 reload 不抢焦点；托盘退出取消后仍可恢复，确认退出覆盖所有 Host。重开与最后一次 idle 竞争时，不得误关正在创建的窗口；创建失败后无窗无保留 Host 时仍要复核退出。
- SAC06–09 交错复核（待运行）：探测投递后抛错、撤销失败后重开并派发、旧计时器晚到、`close` 未结算时激活、崩溃后恢复与退出框并存、进程已登记但窗口表为空。断言无错误冷建或重复 Dispose、旧页原生操作不落到新页，只有当前证明或已确认退出允许清理已初始化的执行者。

CLI 投影由既有 bootstrap 测试回归；桌面验收候选与运行状态见 conversation case catalog/matrix。
未实跑的平台、手机或远端不能据此声明覆盖。

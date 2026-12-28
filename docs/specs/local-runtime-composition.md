# 本地执行组合根

## 状态

当前实现规格。Wave 3.1 将桌面本地会话执行从首个 Window Host 移至独立无窗 UtilityProcess。它与独立 Server Core 复用本地组合、服务工厂与释放边界，不是系统 daemon；不改变跨 Host 写权裁决或已有线协议。

## 1. 目标与非目标

本地执行必须由一个与 renderer attachment 解耦的组合根拥有。renderer 重挂、端口增删和 attachment 关闭只能改变连接资源，不能重新创建本地服务、Agent、Worker 或服务级网络传输。

目标：

1. 复用 `createLocalServices` 这一 Server Core/服务工厂；本地 Host 只拥有一个 `ServiceCollection` 组合实例。
2. 组合实例的 `start`、重复 `start` 和 `dispose` 具有幂等语义；并发启动共享同一个 Promise，不能产生第二个 Agent/Worker 或第二个服务级 transport。
3. 现有 session-resident bridge/owner 继续是本地会话写入权的唯一入口。组合根只持有原始执行服务，窗口 attachment 通过 Host 的既有受保护 facade 接入，不能把 attachment、MessagePort、terminal owner 或 Main 回调注入其他窗口。
4. 关闭顺序固定为：撤销 attachment/驻留 owner 写入权 → 停止本地服务接收新工作并等待任务/Agent 排空 → 关闭会话、终端、文件监听和其它服务资源 → 关闭服务级网络传输与剩余运行时资源。重复关闭复用同一 Promise。
5. 初始化失败必须释放已接管的资源，并将失败传给启动屏障；失败的组合不可被后续 renderer 重挂复用。

非目标：

- 不修改 `packages/shared` 中任何协议、schema、消息类型或 wire envelope。
- 不让 Main 持有业务执行状态，不把跨 Host lease/routing 移入服务组合根。
- 不把一个窗口的 MessagePort、attachment capability、terminal scope、browser/CUA bridge 或 remote connection 当作本地组合的共享资源。
- 不新增第二份 session/task 状态、队列、owner/lease 或 renderer 投影。

## 2. 所有者与边界

```text
Main → SessionResidentHub.hostsById 按执行环境发现 / 同步登记无窗根（含启动中）
        ├─ 无窗 UtilityProcess：LocalRuntimeComposition → 共享的 Agent 工厂 → Workspace Worker
        │    └─ 每条 routeId 各有自己的原 resident bridge → Hub 以实际窗口 Host 裁决 lease
        ├─ Window Host A ─ 私有 MessageChannel A ─→ 根上独立的执行连接与授权作用域
        └─ Window Host B ─ 私有 MessageChannel B ─→ 根上独立的执行连接与授权作用域
                └─ 各自的 renderer / 手机、终端、远端 registry、管理能力与 Main 原生桥
```

执行根不接收 BrowserWindow、renderer 端口、工作区预热名单、终端、浏览器 backend、远端资产与远端连接。Main 只给它进程级环境、凭据加解密桥、语言及进程诊断；窗口接入不构成授权。桌面原生反向调用只允许沿原路由回到唯一当前页面，窗口断开、来源含混或已换代则拒绝。任务组织视图、扩展、远端和平台仍由各自窗口装配；窗口只按需打开独立插件和 MCP 状态管理泳道，不得在断线时充当会话 Worker。Bot 和自动归档仅由无窗根实际自动启动；Cron 仍归 Main，不增加调度队列。

- Hook/MCP 授信、工作区 MCP、工作流和模型辅助走同一执行连接的 desktop/internal 白名单，不是观察者只读操作。模型取消用 RPC cancellation，文本增量按连接和调用号隔离；不序列化函数。插件结果、CUA 观察和 Worker AppControl 只沿已验证的原会话 owner 和桌面连接返回；AppControl 保留 CLI 真绑定、取消和原页面校验，不复制窗口能力。预热释放只撤本窗准备，不杀共享 Worker；未经授权的整工作区重启明确拒绝。
- Bot 的配置、手动操作、通道状态和自动启动归同一个根服务。远端任务通过私有反向通道复用窗口的 `BotProjectRuntime`：显式请求固定来源窗口，后台按完整目标只接受唯一在线来源；缺失或歧义时失败，不改投本机或重放。窗口复核 Host membership、物理连接代和任务目标，远端订阅随原通道撤销，不把连接实例交给根。只有明确的重连请求才可通过唯一窗口发起连接。
- 本地受管 worktree 服务、创建记录和删除租约均在根。仅服务在进程内生成首写 Symbol，普通 wire 字段无权声明；首写沿发起连接准入。终端仍在本窗，创建先登记在途再向根检查最终 cwd；删除取得租约后等各窗此前登记的创建，再复核实际终端，断链或检查失败不作无占用证明。

```text
窗口受管请求 → 原连接 → 根 worktree 服务 → 同进程首写标记 → resident → Agent
窗口登记终端创建 → 根查唯一闸门 → 本窗复核 cwd、创建并登记 PTY → 结算在途
根删除 acquire → settle 会话 → 全窗等待在途并查 PTY → 内部释放目录 → relax → 删除 → release
Worker 验真 → 原 grant + 原连接 → 本窗 AppControl / 原生桥 → 复核原代 → 回包
```

验收：根先 ready 再开 B；A 删除与 B 创建终端、冷恢复交错；伪造首写标志拒绝；窗口换代后旧事件、取消和 AppControl 不落到新页；两窗同时启动后 Bot、归档各只自动启动一次，关窗不停止根。

### 2.1 窗口能力回路

私有执行连接 `client.open()` 返回 `{ id, service, dispose }`；服务端 `run(agent, request, isCurrent, origin, id)` 传递同一 route 内的原连接号和服务端校验的 `desktop | observer | internal` 角色，不从业务参数取值。`desktop` 才能请求本页媒体路径授权；浏览器反向请求还要核对工作区和当前 owner。窗口按原连接号及 attachment 对象复核唯一当前 renderer，调用前后都要复核，旧页面迟到响应作废。无对应来源时拒绝，不借新页面补投。受管目录释放 `releaseSessionsUnderDirectory` 只允许 `internal`，会话删除预检、测量、清理、插件提及和附件预览等需要原 Worker 的入口均不得借管理面另开会话执行者。

```text
窗口 attachment → route + open.id → 根 run(origin, id) → 已有 owner 与连接检查
    ↑ 同一窗口、同一页面、仍有效     ← 同一私有端口的受限反向 RPC
```

## 3. 生命周期契约

### 3.1 启动

- 第一次 `start()` 建立一次服务组合；后续并发或串行 `start()` 返回同一结果/同一 Promise。
- 只有组合根成功返回服务集合后，Host 才发布可用的本地 attachment；端口可以先到达并等待启动屏障，但不能触发第二次组合。
- renderer reload 只执行既有 attach；不得再次发送会造成本地组合初始化的路径。
- 初始化期间若收到关闭，组合进入 closing，未完成的启动不得在关闭后晚到创建 Worker、监听或服务资源。
- Desktop 环境由当前数据根、设备、运行目录和内置配置来源确定，不以首屏项目、窗口号、页面代或登录 shell 采样完成次序分片。首个启动捕获本代进程环境。`findLocalExecutionRoot`/`registerLocalExecutionRoot` 只查写原 Hub，启动期间亦只用原 child；`execution-root` 不进入窗口表、重挂候选、后台目标及窗口空闲回收。旧普通 Host 和无 Hub 的独立初始化入口保留，生产窗口不得因根异常切回该路径。

```text
首窗/并发开窗 → 发现或 fork 根，先登记物理 child，发送无窗口能力的 InitLocal
  → fork 各窗 surface → Hub 绑定原根 → execution/serve + execution/connect → 窗口 InitLocal
  → 原窗口存储准备及装配 + 根的 RPC Initialize → 仍有效的 attachment 才可接单
  → Task / Session / Agent / 后台 → 原连接门面 → Hub 认领 → Worker / CommandInbox
刷新 → 只撤旧页、重挂新页；关窗 → 摘除窗口、保留在途路由 → 仅回收已证明空闲的窗口 Host
窗口崩溃 → 撤该 route → 用户重载 → 发现原根，重建连接，不重放输入
根初始化失败 / 断链 → 封原连接、窗口 Host 退出 → 真实根 exit 后重载才能新建根
显式退出 → 冻结路由 → 封写及连接退订 → 等 RPC 与异步注销 → 释放 Worker 和依赖 → 真实 exit
```

无窗根生命周期为本次 Main 驻留期。最后一扇窗关闭和所有窗口 Host 已空闲都不是退出命令；无窗时仍允许通过原有打开应用入口重连。显式退出、更新与进程故障仍走原有清理预算，超时不是执行空闲证明。冷启动、连接失败或关闭中不重路由已提交命令；任务是否已被接纳只看原命令回执。
- 只有独立 Server 的 `createServerHostServices` 按本进程的任务库路径和规范 Source 身份合并启动，首次异步准备前占位；同一配置及同一组私有依赖复用服务和身份映射器的 Promise，配置、凭据来源、回查或活动上报口冲突时拒绝，不覆盖原注入。是否可用只看原集合生命周期，关闭中拒绝重开，启动失败完成回收或集合关闭后仅撤销本代。此屏障不持有窗口能力、不判定会话写权。

### 3.1.1 无窗根的就绪条件

`hostsById` 有物理进程只代表可以绑定私有路由，不代表可以执行。`@zcode/services/node` 的 `createLocalRuntimeComposition` 在既有 `start(factory)` 内接入服务工厂的就绪检查；Host 的调用签名与私有端口握手不变。只有 `desktop-local` 的 `executionOnly: true` 装配在原 `hostExecutions` 资源记录上提供后台启动动作。窗口、旧普通 Host 和独立 Server 不参与这次检查。

```text
Host 初始化存储 → 工厂核对角色、反向端口、受保护业务 Agent → adopt
  → 工厂返回，停止接收移交；仍为 starting，services 不可见
  → ServiceCollection.runWhileOpen → 同一 TaskIndexRepo 打开并实际读取任务索引
  → 复核原集合、资源登记和执行依赖 → 启动根 Bot、自动归档 → ready
  → Host 发布仍有效的私有连接 → 窗口完成 Initialize
读库中关闭 → closing / 封入口 → 常规关闭等读库离开 → 原释放链 → closed
读库或激活失败 → failed / 不发布 → 回收原集合及已启动的后台资源 → 拒绝 start
```

- 根必须有 resident 保护、AppControl、远端 Bot 反向口、归档和终端占用检查；禁止混入窗口管理面、终端资源或远端连接。`protect` 不得返回空值或原始 Agent；私有连接仍从集合取原始 Agent，后台与受管首写只取保护后的对象。窗口必须同时提供管理面和完整的根资源代理，不能因缺失 Bot 代理在本窗启动后台。
- 读库成功（包括空库）、原始 Agent 与 Task 仍匹配装配实例、syncer、AppControl、Session、受管 worktree 及清单可用、没有本窗终端，才允许向 Host 交出终端检查和归档补扫入口、同步激活后台并提交就绪。关闭后旧入口不得再提供终端准入或补扫。只用既有集合、资源登记与组合状态，不新增健康表、轮询、Worker、窗口依赖或网络预热门槛。就绪不是空闲；运行中仍由原 Agent 与 CLI 证明空闲。
- 工厂已返回后再调用 `adopt` 必须拒绝，不能在就绪检查期间插入新集合。等待和激活后均须防止关闭重入；晚到结果不能复活已关闭的集合。启动失败沿现有屏障保留原错与清理错误，不把未发布的根交给窗口重用。
- 常规关闭等实际持库准备结束才交给 Task 关库。同步 `dispose()` 仍立即发起所有释放；若 Task 已关库后异步建目录才返回，只对原开库操作晚到且仍打开的句柄补做释放，不为清理重新开库。

### 3.2 关闭

```text
逻辑 workspace（身份 + 原目录 + 远端连接复核）→ 物理启动 flight → 本代配置及能力屏障 → 只读/模型执行
窗口摘除 → 原始 Agent 核对服务在途与准备屏障 → CLI 空闲证明 → 同代复核 → 交还 Host 裁决
停止 → 固定原 foregroundExecutionId 和路由 → 现有 Worker → CLI 核对目标；无目标拒绝
```

- 相同逻辑键但目录或远端连接不符的旧请求不能借用、撤销或清空正在分配和已经发布的 Worker。只读观察与写入等待同一轮配置；准备失败只撤本轮，真实闲置前不得回收。旧代 `unavailable` 不清后继工作区。预热释放不能取消在途模型启动或重启整个 Worker。
- Task/Bot 与直达 Agent 的 V4 `stop` 必须携带操作发起时已观察的执行号；缺失、空白时返回不可停止，不读取最新快照补号，不拿 runId 替代。保留旧调用签名及本地 controller-only 取消；不改 wire。
- 删除由原工作区执行端判断是否正在使用，仅本机确无执行端时才走管理进程；路由冲突、启动中、配置失败都不等于无执行端。管理进程准备期间出现新的工作区分配，本次交接失效。批量预检按实际连接代分组，远端句柄只参与 Host 选路，不带入 CLI 的严格目录结构。
- 验收：挂起工作区判定或配置后并发订阅、发送、旧端释放和关窗探测；只有同路由共享一次启动，旧端失败，探测非空闲。切换 Worker、同 ID 重开、旧代迟到回包均不能确认新代。停止 A 的间隙切到 B，投递只能指向 A；无执行号时没有 wire 请求。

```text
close requested
  → mark closing / reject new local execution
  → detach attachment ports and revoke resident local owner
  → close services through disposeServiceResourcesAndWait
       封频道和后台输入 → 等待已进服务的 RPC、Bot 取消上传及索引收尾
       → task/syncer → Agent/Worker → terminal/session/file watcher/subagents
       → provider and managed runtime resources
  → dispose service-level network transport and remaining helper/runtime resources
  → settle one shared close Promise
```

`dispose()`（进程 exit 的同步尽力路径）与 `disposeAndWait()`（常规排空路径）必须共享同一关闭屏障；第二次调用不能重复调用服务实例的 dispose，也不能把关闭后的集合重新注册为可用。同步路径不能推迟到微任务才发起，仍须把实际返回的异步清理纳入屏障。窗口摘除不是服务退出，退出裁决沿用[总规格 §4.1.0](desktop-agent-evolution.md#410-多入口并发与退出裁决验收要求不代表已运行)。

### 3.3 工厂移交和失败

```text
createLocalServices → 逐项登记资源 → adopt(集合) → 装配、根就绪检查及激活完成且集合 open → ready
       │中断                         │关闭、替换或迟到
       └→ 携带回收屏障的失败          └→ 不发布，按集合身份立即回收一次
                 └──────────→ 等待已知回收结算 → 拒绝 start，禁止重启
```

- 同步工厂尚未返回就抛错时，由工厂启动排空；组合根与异步 Server Core 入口等待这次回收，保留原始异常及回收异常。构造阶段的配置资源随 ProviderRuntime 成功构造才移交；监听、自动归档、增强器、索引每项独立撤销，一项失败不能截断后续清理。设置投影与已准入的手动派发在关闭前排空；Task 在 syncer 或 Bot 退订阶段中断、尚未开始释放 Agent 时，组合根才接回 Agent 释放，不能因 Agent 自身报错再次调用它。
- 非 `desktop-local` 服务注册的原始 Agent 是 Source 连接的 authority，不得替换。HTTP 由可信连接 scope 进入请求上下文，Task、共用 syncer（含 rename/delete）、Session、AppControl 及 worktree 等内部调用在调用时按该 authority 取当前连接的 Agent；不缓存、不把连接写入注册表，事件订阅保持同步。无连接的后台工作仍归原 Agent；桌面只走现有 owner 装饰器。
- 回归场景：同一 Source 两个不同写权的连接交错调用 Task 发送、改名和删除，确认分别命中自己的连接门面；交错插入无连接后台调用仍命中原 Agent。重复订阅同步返回可撤销句柄，断开其中一端不影响另一端。此场景未运行。
- `adopt` 只在本次 starting 期间接收同一 open 集合。拒绝的异物或晚到集合立即交还释放入口，不能覆盖已认领对象；工厂已结束后另行到达的回调不得改写既有终态。关闭先封集合注册、频道发布、旧频道的新调用和订阅，再等执行链和索引停止，最后释放依赖；不借此撤销其他执行环境的归属。

## 4. 验收场景

1. 两次 `start()`（含并发）只调用一次 `createLocalServices`，返回同一个服务集合；只存在一个 Agent/Worker owner。
2. renderer reload 或第二个 attachment 不会重新创建服务组合；原组合继续服务，新的 attachment 只建立自己的 facade。
3. attachment A 关闭不会销毁 attachment B，也不会释放本地组合；最后 owner/Host 关闭才进入组合关闭。
4. attachment A 的 MessagePort、terminal scope、remote capability 或 browser/CUA bridge 不会出现在 attachment B 的 service overrides 中。
5. 组合关闭时先撤销 owner/attachment 写权限，再等待执行资源，最后释放服务级 transport；关闭请求重复到达仍只有一条释放链。
6. 服务工厂中途抛错时，已创建的服务/transport 被释放；后续重挂不能复用半初始化组合。
7. Main 仍负责启动接线与跨 Host 路由；协议文本与现有 session-resident owner/lease 行为保持不变。
8. `start → adopt → close → factory 返回`、`start → close → 迟到 adopt` 和 `adopt → factory 抛错` 都只释放原集合一次；启动失败不得早于已接管资源的清理结算。工厂与清理同时失败需保留两个原因。关闭期间及关闭后再次 start 不得返回曾经成功的集合。
9. `dispose()` 在进程退出的同步栈立即发起已接管资源的 best-effort 释放；常规 `disposeAndWait()` 等待真实收尾。关闭过程中再次请求关闭仍拿到同一 Promise。

10. 装饰 Agent 抛错、增强器创建后装配失败、归档 start 抛错：逐项记录回收次数；注入一个抛错的退订，确认索引、任务和 transport 仍各清理一次，启动保留两个错误。非 Task 的失败不得触发 Task 已关闭的库二次释放。
11. 对已发布的频道保留引用，关闭期间再次发布、调用和订阅都应被拒绝；完成后集合不再持有服务。工厂提前接管 A 却返回 B 时两者都回收，后续迟到 adopt 不得改写结果。
12. 同一 Source 的两个等价启动在准备期间、就绪后各取一次，核对 Promise、集合和映射器身份；不同 Source 不共享，替换回查口不接管；关闭期间拒绝重新装配，完成后可开新代。两个 Desktop 组合的父端口各自注册，装配失败或关闭只移除本组合的广播监听。
13. 在频道调用同步栈内触发关闭并挂起返回，另让 Bot 取消上传等待 Task；两者结束前不释放 Task、Agent 和终端。调用失败只交回原请求，不当作清理失败。重复关停只返回同一屏障；退出路径仍在当前栈发起清理。发布时改变外部 overrides 不得让已经校验的 Agent 退回共享实例，模型服务转调也按连接取 Agent。

### 4.1 Wave 3.1 可重复验收（场景，非运行记录）

1. 暂停根装配，打开同环境 A、B，交换数据库 ready、执行 Initialize 和关页顺序：只能有一条无窗根登记，两窗各自绑定；核对真实会话 initialize、create、后台发送及只读订阅均进同一执行进程，不以预热次数替代。不同数据根不得复用。
2. A 持有写权，B 只读，关闭 A、崩溃 B、重载或再开窗口。核对根 PID 与原 Worker 未变，旧连接失效、未重发输入；重挂只使用新的页面能力。尝试重绑无窗根、向根直接投递 renderer 端口、跨窗调用原生操作和复用已失效的页面回包，均拒绝。
3. 让服务工厂抛错、故意断开私有通道、延迟旧代 exit。失败代不能发布、管理实例不能执行会话；明确退出后由用户重载发现或新建根，旧代不能清除后继。正常重载不重复冷建。
4. 最后关窗时挂起审批、已接受命令或终态投递；等待窗口空闲回收，不得自动终止执行根。显式退出并延迟在途 RPC 和连接 dispose，核对原连接封写、注销与工作排空先于 Agent 释放，重复退出只释放一次。
   - Host 收到常规退出 → 同步封写并发布唯一关闭 Promise → 撤销数据库启动与在途绑定 → 排空并返回原结果。让绑定的 abort 监听器同步再次请求退出，或在端口退订时重复退出：两次调用须得到同一 Promise；挂起排空时均不结算，令清理阶段失败时两者须看到同一失败，不能先返回空的成功结果。进程 exit 的同步尽力回收不构成常规排空成功。
5. 挂起根实际持有的任务索引读取，重复 `start`，先送达两个私有端口并撤销其中一个；检查状态仍为 `starting`、`services` 不可见、后台未启动、没有 Initialize。允许空库读取成功后，Bot 与归档各启动一次，只有未撤销端口收到 Initialize。
6. 分别让读库失败、读库期间常规关闭、归档启动抛错、交出终端或归档入口时同步重入关闭；确认不发布端口，常规关闭在读库离开后才关库，已登记的 Agent、Bot、transport 各清理一次。关闭后调用旧终端检查及归档补扫必须失败。读库中追加同集合或异物 `adopt` 均拒绝；后者单独回收。再令清理失败，启动错误须同时包含两个原因。
7. 分别移除根 AppControl、把 `protect` 改为原样返回、注入窗口远端连接、让窗口缺失 Bot 代理：均应在业务启动前失败且不降级。让外部模型目录预热挂起、无任何窗口在线或已有 Worker 忙碌，均不应凭此拒绝就绪。
8. 挂起根索引首次建目录，调用同步 `dispose()`，确认本栈已发起 Agent、Task、transport 清理。恢复建目录后若出现晚到句柄，关闭屏障要等该句柄释放；已关句柄不得二次释放，不能再读取索引或启动后台。

### 4.2 可重复的进程内回归片段（验收源码，未执行）

在已有服务依赖的 Node TypeScript 环境中使用；不启动真实 Worker 或数据库。用显式闸门而非定时等待，覆盖关闭重入、迟到移交和失败后重复启动。

```ts
import assert from "node:assert/strict";
import { ServiceCollection } from "@zcode/services";
import { createLocalRuntimeComposition } from "@zcode/services/node";

const created = new ServiceCollection();
const gate = Promise.withResolvers<void>();
const cleanup = Promise.withResolvers<void>();
let starts = 0, closes = 0;
let nested: Promise<void> | undefined;
const owner = createLocalRuntimeComposition<ServiceCollection>({
  dispose: () => assert.fail("不应降级为同步退出"),
  disposeAndWait: () => {
    closes++;
    nested = owner.dispose();
    return cleanup.promise;
  },
});
const start = () => owner.start(async adopt => {
  starts++;
  await gate.promise;
  adopt(created);
  return created;
});
const first = start();
assert.equal(first, start());
const closing = owner.disposeAndWait();
assert.equal(closing, owner.dispose());
gate.resolve();
await gate.promise;
assert.equal(nested, closing);
assert.equal(owner.state, "closing");
cleanup.resolve();
await assert.rejects(first);
await closing;
await assert.rejects(start());
assert.deepEqual([starts, closes, owner.state, owner.services], [1, 1, "closed", undefined]);

const released: ServiceCollection[] = [];
const failed = createLocalRuntimeComposition<ServiceCollection>({
  dispose: () => assert.fail(),
  disposeAndWait: async service => { released.push(service); },
});
let late!: (service: ServiceCollection) => void;
const a = new ServiceCollection(), b = new ServiceCollection();
const failure = failed.start(async adopt => { late = adopt; adopt(a); return b; });
await assert.rejects(failure);
assert.equal(failed.start(async () => b), failure);
assert.throws(() => late(a));
assert.throws(() => late(b));
await failed.disposeAndWait();
const c = new ServiceCollection();
assert.throws(() => late(c));
assert.throws(() => late(c));
assert.equal(released.length, 3);
assert.equal(new Set(released).size, 3);
assert.equal(failed.services, undefined);
```

## 5. 实现落点

| 文件 | 职责 |
| --- | --- |
| `packages/services/src/localRuntimeComposition.ts` | 一次性 start、启动检查与同步提交、共享 close 屏障、工厂失败回收、组合生命周期状态 |
| `packages/services/src/node.ts` | 通过既有资源登记核验根装配与实际任务库，在就绪提交阶段启动根后台，复用原释放入口 |
| `packages/services/src/collection.ts` | 服务集合生命周期守卫，拒绝关闭后注册/重复释放造成的隐式第二条路径 |
| `packages/desktop/src/host/index.ts` | 用组合根替换 InitLocal 内直接持有的服务初始化/释放引用；保留现有驻留 owner、attachment registry、Main 私有桥和远程 registry 边界 |
| `packages/desktop/src/main/localExecutionProcess.ts`、`sessionResidentHub.ts` | 无窗进程发现、登记与连接；沿用唯一 Hub 路由，实际退出后撤销 |
| `packages/desktop/src/host/localExecutionSurface.ts` | 窗口私有管理门面及反向调用边界；执行链路断开不降级 |

桌面进程接线与服务就绪屏障不引入 shared wire contract，不改变独立 Server CLI 的安装、发现或生命周期。

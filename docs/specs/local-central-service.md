# C1 · 本地中央执行服务

本规格约束 Desktop 本地执行。沿用[本地执行组合根](./local-runtime-composition.md)的私有通道、存储准备和关闭顺序，以及[多入口执行合同](./desktop-agent-evolution.md#41-中央执行与多端接入的验收合同目标非验证记录)。C1 补上跨组合的物理进程隔离、中央就绪与窗口接入条件，不替换 CLI、Source Server 或桌面进程管理器。

## 进程模型与发现

```text
Main / SessionResidentHub.hostsById（唯一地址簿、窗口路由与 resident 写权）
  ├─ 按环境发现或 fork 无窗 UtilityProcess，登记原 child 后发送 InitLocal
  │    └─ 中央服务 → 一个 ServiceCollection → 原始 Agent → Workspace Worker / CLI
  │          ├─ 原 resident 保护的 Task、Session、Bot、受管 worktree、自动归档
  │          └─ 每条私有 route 的 resident server / bridge → 同一个 Agent
  ├─ Window Host A（surface）← 原 MessageChannel A → 中央服务
  └─ Window Host B（surface）← 原 MessageChannel B → 中央服务
```

- `ensureLocalExecutionProcess` 以数据根、Home、设备、启动目录和内置配置来源定位本次 Main 驻留期的根。启动中复用原 child；退出中拒绝，只有真实 exit 后可重建。窗口、项目、首屏、PID 和页面代都不是环境键。不增设常驻系统 daemon、监听端口、发现文件或第二张进程表。根自身登记、进程接线或 `InitLocal` 投递失败时，沿原 `launch.dispose` 屏障回收本次 fork 的 child。已登记的失败根在真实 exit 前仍占用环境。窗口登记、`bindLocalExecution` 或端口交付失败只撤本窗接入；首窗失败也不能证明根未被其他窗口复用或未开始后台工作。
- `connectLocalExecutionProcess` 由 Hub 核对原 child 和窗口身份后绑定一次，以 `execution/serve`、`execution/connect` 交付配对端口。只接既有 `resident-execution` 协议；发现地址、传递端口、RPC Initialize、内部连接可用、取得会话写权是不同事实。窗口不接收原始 Agent 或中央集合。
- `@zcode/services/node` 的 `createLocalServices` 在组装前固定本地 Desktop 进程的集合身份和角色。C1 收紧旧规格中无 Hub 的普通 Desktop Host 入口：`desktop-local` 非根必须提供完整 surface，不再允许两个注入点同时缺失时自建执行者。一个进程不能借另一个组合实例重开根、混装窗口或在排空时换主。只引用原集合和组合，不复制 `starting/ready/closing`。`discoverLocalCentralService` 只在无窗进程内发现已发布的原根，提供进程号、已有 Worker 身份查询及原 Agent 的空闲取证；不是跨进程地址簿，不暴露写接口。窗口只能通过 Main 的私有线路接入。

## 启动、接入与执行

```text
根：准备应用存储 → 固定根身份 → createLocalServices(executionOnly: true) → adopt
    → 原 TaskIndexRepo 开库、读索引 → 核对装配实例 → 激活后台 → 组合 ready
    → Host 发布私有 RPC → 允许对应集合启动本机 Worker
窗：固定 surface → 惰性管理面 + 原连接装饰器 → $open(internal)
    → 同连接 getStorageStartupState 往返 → 复核本代集合和代理 → 组合 ready
    → attachment 按各自连接绑定 → resident owner/lease → CLI CommandInbox → Runtime
```

- 一个组合仍只启动一次。窗口必须同时具备根资源代理、管理面与经过连接装饰的 Agent，缺失时拒绝，不能退回窗口执行。管理面不能提供会话执行方法。窗口的私有 Agent 只许插件、MCP 状态等控制面工作；即使误调用其工作区分配路径，也不能在本窗拉起会话 Worker。窗口继续拥有本窗终端、平台、原生反向调用、远端 registry 与任务视图。独立 Server、stdio 不参与 Desktop 进程占位。
- `connectLocalCentralService` 借用已由 Host 打开的内部连接，不再发 `$open`，不分配新连接号。以 Host 的启动目录（未指定时为本进程 cwd）做一次只读存储状态查询。它只观察已有绑定，不创建工作区、不唤醒 Worker；返回 `null` 也是有效回包。只确认原通道可达，不采用返回内容作为存储就绪、工作区归属、空闲或执行成功的证据。拒绝、断链、错误响应或等待中关闭均不得发布。窗口已有 RPC 关闭负责拒绝未完成请求，不靠延时判成功。
- 本地 Worker 分配前和异步环境准备后，复用 Agent 的 spawn admission 复核原集合与角色。真实空闲沿用 `probeAgentHostIdle` 的服务活动代、Worker 代与 CLI 证据；不在被探测集合上以新业务调用包裹空闲探测。已有 Worker 身份只做 `existing-only` 查询，逻辑键 `workspaceIdentity?.trim() || workspacePath`，保留原 cwd；远端 identity 或 `remoteSessionId` 不能在本机查询或启动。
- 会话创建预留和 Agent 的 `runSessionOperation` 在中央进程内进入原 `ServiceCollection.runWhileOpen`。打开项目库后、原 worktree 删除闸门放行后，分别在预留写入和真实投递前复核原根；关停交错则拒绝未投递操作，已投递的原 ACK 或错误不因之后关停被改写。闸门仍用原会话 ID 与 tasks-index 中的实际 cwd；不为接入重建删除租约。窗口私有管理面没有创建预留权。
- 路由身份、原页面和 owner/lease 仍由 Hub、resident bridge 与连接 scope 裁决。业务输入和重试走原 commandId、原意图与原 ACK。CLI 独占 lifecycle reservation、CommandInbox、执行代、成员表、发布排空及驻留租约；不在中央服务另建队列、租约或成员投影。桌面连续流与 Web 远程快照/补帧沿用同一事实源。

## 脱离、失败与关闭

```text
刷新 / 关窗 / 窗口崩溃 → 原 scope 失效、退订、撤本窗路由 → 根及已接纳工作保留
根启动失败 → 原组合拒绝发布 → 原资源屏障回收 → Host 退出 → Hub 按物理 exit 撤址
显式退出 → 冻结路由、关闭私有连接 → 组合 closing → 不可发现、禁止新分配
         → 停后台、排空在途 → Task/syncer、Agent/Worker、依赖释放 → 集合 closed
```

最后一个窗口脱离不是停止命令。启动和关闭在异步边界交错时只认原对象；迟到探测、启动回包和旧引用不能复活或影响后继。清理沿用 `disposeServiceResources` / `disposeServiceResourcesAndWait` 的同一屏障，启动错误与释放错误都保留。只有释放成功才撤掉进程内占位；释放失败时不再可发现，也不能用同一进程重开根。断链不改投、不重放，未知副作用按原回执查询。重连重新经过物理发现与绑定，不复用旧页面权限。

### 同步重入与失败隔离（2026-12-28）

```text
Hub 登记原根 → 接线 → InitLocal → 复核原根（失败：只清理本次 fork，真实 exit 才撤址）
窗口登记 → 绑定原根 → serve → 复核 → connect → 复核 → 窗口 InitLocal
                         └ 失败：分别尝试关闭两端 → 仅撤本窗 Host → 原 exit 屏障清理 route
```

- 接线与端口投递都可能同步触发关闭。根在登记后、接线后和 `InitLocal` 返回时必须仍是同一可用 child；窗口在绑定后、每次端口投递返回及初始化前复核本窗、原根和 Hub，不给迟到的接入改投新根。任一端口关闭抛错也要尝试关闭另一端，并保留原始交付异常与清理错误。真实 exit 上的根回调各自隔离，单个观察者抛错不能阻断其余清理与退出等待者。
- 空闲结果从中央入口开始到返回始终要求同一已发布根和同一 `ServiceCollection.idleRevision`。在 Agent 内部探测完成后、中央调用方恢复前进入又退出的工作同样使结果失效，不新增活动计数。

### 显式退出与写权交接（C1-5，2026-12-28）

```text
Main 显式退出 → Hub.freezeRegistryForShutdown() → 冻结原归属快照 → 各 Host 排空 → 真实 exit
  冷开 / 接管 → 回查运行租约 → 撤销原空闲探测（仅接管）→ 每次回调后复核冻结，未投递则拒绝
  已投递接管 → 等原 owner 回执 ┬ 拒绝：保留原写代，返回原错误
                              └ 已卸载：摘旧树并结算原请求，不签发新写代
```

- `SessionResidentHub` 只用原 `registryFrozenForShutdown` 封住新授权，不把冻结等同于 child 已退出、运行已停止或旧 owner 已释放。冻结后新接管与冷开一样明确拒绝；同号在途重投仍先合并。已发出的交接由原握手按原写代结算，成功卸载后只清内存并通知原请求方及观察者，不改写冻结快照，不把已撤销的授权交回旧主。正常退订、运行收尾和回执仍可排空。
- 验收：两窗绑定同一根，分别在冷开回查、接管前、接管回查、唤醒原 Host 时冻结；不得新签写代或向旧主发出卸载。若冻结前已投递，重投同号请求后分别返回忙拒绝和卸载成功，再重复回包；原请求仅结算一次，前者保留旧写代，后者无 live owner，两个分支均不授予请求窗写权。

## 可重复验收场景（非运行记录）

1. 并发打开两窗，挂起根读库：Hub 只登记一个执行根，内部连接均不能提前就绪；空库完成后两窗均接通，不因握手产生 Worker。重复组合、角色混用和关闭中的再次组装被拒绝。
   - 同一组合的重入 `start` 复用原承诺，不执行第二个工厂；另一组合不能接管或释放已移交的同一 Desktop 集合。两窗分别绑定不同 route，读索引返回 `false` 也只激活一次。两条线路各自按 `$open(internal)` → 同号 `getStorageStartupState` → 本窗 ready 的顺序推进；一窗回包不能代另一窗就绪。两次空回包均不调用 `prepareStorage`、`initialize` 或进程分配。进程内验收经 `@zcode/services/node` 的 `connectLocalCentralService` 复用同一只读检查与提交复核，不开放进程登记、后台激活或会话写入。
2. 两窗访问同一会话：只有一个真实 Worker 归属，只读方不能借用写权；重挂后旧连接迟到不得影响新连接。管理面误调普通路径、显式 identity、远端目标均不得拉起聊天进程；插件和 MCP 状态仍能按需使用。
   - 窗口组装只检查管理面及装饰后连接保留 `listPlugins` 和 `listMcpServerStatuses`，不以真实调用试连。A 写、B 只读，B 重挂前后都能按需查插件和 MCP `status`；不转入根的会话通道，不改变原写代。旧连接关闭后不能借已取出的方法派发新请求；B 再次订阅后仍须独立判权，拒写不影响查询。
3. 在 `$open` 后、首个只读回包前断开，或读库中退出：启动失败且不发布，不留下后台扫描、Worker 或传输。根身份查询期间关闭，旧引用拒绝返回结果；空闲探测期间进出一次工作应判非空闲。
4. 挂起项目库读取或 worktree 闸门后显式关闭：不能迟到提交预留或向 CLI 发送。若已进入 CLI，关闭等原请求结束，不能重写回执或二次派发。
5. 排队、审批或收尾期间关最后一窗，重新开窗连接原根；原命令不重发。显式退出等待原关闭屏障；恢复时只能在原 child 真实退出后使用新根。独立 Server 和远端同路径目标不受本机进程角色影响。
6. 分别让根进程接线或 `InitLocal` 投递抛错，延迟真实 exit：原 child 进入既有清理屏障，同一环境不能再 fork。另让 A 窗登记、绑定或交付 `execution/connect` 失败（含 `execution/serve` 已送达），B 窗同时接入：A 的端口关闭、原窗口 Host 退出后撤销对应 route；B 仍可使用同一根，不重放输入。

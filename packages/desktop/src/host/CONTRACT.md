# Desktop Host：会话驻留与任务实时桥

共享协议由 `@zcode/shared/session-resident` 和 `@zcode/shared` 定义。Main 的 `SessionResidentHub` 是跨 Host 会话写归属和只读 lease 的唯一权威，`TaskRealtimeBus` 只协调任务执行路由。Host 桥不复制任务、会话投影、命令队列或写租约事实。产品规则见[驻留与挂接](../../../../docs/specs/session-resident-attach.md)、[本地执行组合根](../../../../docs/specs/local-runtime-composition.md)与[任务实时同步](../../../../docs/web-remote-control/task-realtime-sync.md)。

## 入口与状态所有者

- `sessionResidentBridge.ts` 是 Host 驻留能力的唯一公开入口，装配和现有回归场景只从这里导入桥、owner 工厂、只读 grant 类型及纯工具。`session-resident/` 仅是内部实现目录，不向装配层扩散路径。
- `session-resident/bridge.ts` 统一处理 Main 信封、acquire / takeover / release / resync / read 五类请求关联与桥工作计数。先校验、登记再发送，发送失败摘掉本请求并拒绝；回包先摘原请求再结算。`bridge-types.ts` 声明接口，查询方法复用共享 `SessionResidentReadonlyMethod`。
- `session-resident/readonly-subscriber.ts` 管理本桥的只读 lease 索引、原观察代的生命周期水位、失联提示和工作区 emitter；不创建额外请求表或本地 Agent 订阅。
- `session-resident/owner-bridge.ts` 维护 Main 已授予本路由的 owner 对象、操作计数、可信订阅、首帧暂存、退订和整树交接。`owner-types.ts` 区分只读 grant 与可变内部记录；`owner-queries.ts` 只借用原登记表，按白名单分派查询并复核 resync 原连接。
- `session-resident/utils.ts` 只做工作区目标规范化、可信 carrier 清理与构造、错误转换，不持有状态。身份为 `workspaceIdentity?.trim() || workspacePath`，路径仍用于物理操作；本地驻留查询不接收调用者自带的远端句柄或连接授权。
- `sessionResidentAgentService.ts` 是服务公开入口。`sessionResidentAgentServiceFactory.ts` 创建每个 attachment 的服务门面，只保存本端口的订阅与本地 grant 绑定，不能借用其他 attachment 的订阅或权限。`sessionResidentAgentServiceExecution.ts` 实现执行连接的客户端和服务端。
- `windowHostAttachmentRegistry.ts` 是 Host attachment 的唯一生命周期登记表，负责可信 scope、端口换代、父子 attachment 关联和实例级撤销；它不保存服务业务状态，也不替代 `sessionResidentBridge` 的 lease。
- `windowRemoteConnectionRegistry.ts` 是 Host 内远端逻辑会话的唯一 owner，负责 `remoteSessionId`、工作区绑定、逻辑换代和释放。受管 Source 的物理连接和自动重连由 `sourceServerConnectionManager.ts` 负责；注册表只订阅连接变化，不复制会话业务状态。见[远端 Source 断线重连契约](../../../../docs/specs/remote-source-authority-reconnect.md)。
- 连接注册、角色校验、端口创建和进程调度不归驻留桥或任务实时桥。
- `taskRealtimeBridge.ts` 的 `createTaskRealtimeBridgeForHostInit` 只为含 `hostId` 的 `InitLocal` 创建端口；`createTaskRealtimeBridge` 将 `SessionRealtimePort` 接到该 Host 的 parentPort，并提供 `hasPendingWork()`。

```text
窗口 attachment → 本窗口私有执行连接 → 根上对应 route 的驻留桥 → Main Hub（窗口逻辑归属）
                                         └→ 复核 grant → 原 Agent / Worker → CommandInbox
Host 服务 → taskRealtimeBridge → Main TaskRealtimeBus → 原物理目标 / 工作区观察者
```

## Window Host 接入中央服务

按[本地中央执行服务](../../../../docs/specs/local-central-service.md)区分物理角色与连接身份。只有无窗 `execution-root` 装配 `executionOnly: true`、持有本地会话 Agent 和 Worker。`execution-surface` 只接 Main 配对的私有端口；`executionBackgroundRoute` 只供根的后台驻留桥使用。

```text
Main → execution/serve → 根读库并就绪后发布 resident-execution
     → execution/connect → 窗口以同一条线路装配根资源代理、管理面和 Agent 装饰器
窗口 → $open(internal) → 同连接 getStorageStartupState → 复核原集合与代理 → 允许接入
```

- `localExecutionSurface.ts` 的管理代理只按名单惰性开放插件、MCP 状态和自动化管理；释放、进程取证和空闲探测只看已有实例。不得暴露工作区初始化、会话创建、会话命令或会话订阅，也不得用管理面证明执行根空闲。受管 worktree、清单与 Bot 通过根资源代理访问。
- `decorateLocalAgentService` 在服务注册前装饰一次。调用时按原 attachment scope 或宿主内部身份选连接，事件注册保持同步。旧 scope 失效不能改用内部连接。握手只读现有状态，`null` 是有效回包，不证明存储就绪或授予写权。
- 验收：缺少任一装配项、角色不符或首个只读回包前断链时不发布窗口服务。两窗共享根但不共享连接权限；一窗重挂后旧调用不能借新页面、另一窗口或本地管理面执行，已接纳输入不重放。终端、原生操作与远端 registry 留在原窗口。

## 写准入不变量

- 所有带 session 目标的写入口必须经过同一个 `runLocalOperation → withOwner` 路径；readonly lease、owner 正在撤销/释放、旧 owner 已被撤销时，均不得调用真实 `agentService`。
- 无 ID 的 `createSession` 与 `sendConversationCommandV4(createSession)` 必须通过 services 的 `withSessionCreationAdmission`，在持久层给出真实 sessionId 后先取得 owner，再投递首条写请求。
- 删除、关闭会话使用 `runOwnerRelease`：先封住同一 owner 的并发写，只有真实删除/关闭成功才通知 main 撤销 owner；失败不能清掉写权。
- owner 桥的异步回调只能校验并操作捕获的 owner 对象及 `writeLeaseId`。Worker 换代或部分释放后递增 `runtimeRevision`，原订阅、读取结果和反向绑定不得借用新代。`stopping` / `faulted` 不等于写权已释放，交接期间的通知不能越过真实释放回执。

## 只读与接管

- 只读订阅、resync 和白名单查询沿用 owner Host 的可信 v4 connection；它们不拥有输入、审批、设置、附件上传或 runtime 控制能力。仅 `getSessionLifecycle` 允许无 lease 探测；查询在入口核对工作区、目标与内层参数，返回前再核对原 base、owner、写代对应的对象、运行代和订阅。`queryConversationCommandsV4` 不额外注入 `sessionId`。
- `session-resident:<leaseId>` 是 owner 为每条只读 lease 建立的独立连接。清除调用者的可信字段，只使用原订阅能力。桌面连续投递与移动可重放投递不互借连接；resync 和退订只操作原订阅，不唤醒新 Runtime。
- 首帧可能早于订阅 ACK，先按工作区和 topic 暂存，单次最多 1,024 帧、32 MiB UTF-8 JSON。超限拒绝整批并清理真实订阅。ACK 后只放行对应 `subscriptionId` 的原始帧；同一会话的多个端口按各自 lease 分离，不能只凭订阅号跨端口操作。
- 只读 ACK 到达时若已被替换、请求仅允许写入或本地已是 owner，必须退回该 lease 并拒绝。成功时先登记 lease 并调用原端口的 `onReadonlyLease`，再 resolve；普通 owner grant 则等本地绑定成功、`noteLocalOwner` 确认后才清旧只读态。
- 旧 lease 的帧、失联、读回包不能污染后继。仅最后一条有效观察 lease 失效才由失效路径发出会话级故障；生命周期读成功时同步记录 revision，失联快照必须越过该水位。退订不是显式重开，不清失联提示。
- 接管是显式动作，不由只读订阅自动升级。owner 必须先通过 `releaseIdleSessionForTakeover`，且所有在途 owner 操作、订阅退订和运行实例状态满足 §13 的空闲边界；`ready` 或窗口 detach 本身不是空闲证明。
- owner 被撤销后，旧 attachment 的写调用返回 `sessionResidentOwnerRevoked`，不能因为残留 readonly 映射降级为普通只读或旁路到本地 base。

## 事件顺序

```text
attachment 写请求
  → bridge.runLocalOperation
  → main acquire / 当前 owner 校验
  → owner grant 与 attachment 绑定
  → 真实 agentService 写入口

显式 takeover
  → main 串行 takeover
  → 旧 owner 同步封写
  → releaseIdleSessionForTakeover + 退订结算
  → main 替换 writeOwner
  → 新 owner 重新 subscribe 后恢复写入
```

## §13 异步结算与失败边界

```text
原端口 + workspace + session → 本次 acquire → 原 grant / readonly lease → 原订阅 ACK
撤订 / 断线 → 立即停转帧 → 等原订阅返回 → 仅退原连接 → 结算原请求
交接 / 主动关闭、删除 → 同步封整树 → 叶到根核对原 Worker → 退订排空 → 一次提交
                                  ↘ 部分失败：保留原写代，已卸载的投影失效，显式重挂
```

- `getSessionAccess`、查询或同 Host 的接管结果不授予端口写权。显式接管只接受本端口仍有效的桌面只读路由；旧端口退订、被替换或断线后不能借新 grant。进程内后台调用只复用当前已发布的 grant。
- 无窗保留时，进程内后台订阅与写入都复用原 Host 已发布且未封写的 grant，不为已绑定 child 再发普通 acquire；没有当前授权时仍由 Main 裁决。端口不走该捷径。断开一个端口只撤该端口的连接、帧与在途回执，不撤销同宿主后台执行或其他端口的订阅。
- 接管的每个节点必须收到本轮 `released: true`。主动关闭、删除的后代同样先走空闲释放，根以本次真实关闭或删除成功为准，历史重放不作释放证明。关闭成功不可因退订失败重新开写；整树同时撤销后只用根的原写代通知 Main 级联。
- 验收：子节点已释放而父仍忙、Worker 换代或退订失败时，不换主、不丢绑定、不复用上轮证明；未受影响的观察者继续收帧。取消中的订阅即使 ACK 晚到，退订也只结算一次且不能提前答复成功；旧 lease 的查询、帧和撤销不得污染新连接。桌面连续投递与移动可重放投递沿用各自可信连接，不改信封。

## 工作屏障与实时命令

```text
发起端 → 共享 schema 校验 → 登记 pending → Main 分配物理投递号 → 唯一 owner 处理者
                                      ├→ 原物理号只回执一次 → Main 恢复原请求号
                                      └→ 处理者实际结束 ── 两者都完成才移除 ownerDeliveries
```

- 驻留桥的 `hasPendingWork()` 覆盖五类请求、parentPort 处理、端口断开后的异步清理及 owner 在途操作、订阅、退订和封写。`dispose()` 先关闭 owner 侧，再尽力释放只读 lease，清理 emitter 并拒绝未结算请求。`dispose` 不是物理进程退出。
- 实时桥按原请求号关联执行租约和 owner 命令。发送失败立即摘除并拒绝；签发成功时 `ownerHostId` 必须是当前 Host。收到实时事件后按有界 `eventId` 窗口去重，单个监听者失败不截断其他观察者。
- owner 命令不能广播：没有处理者或处理者不唯一时拒绝，物理投递尚未结算时不重复执行。`void` 处理者可稍后显式回执，返回本身不是成功。Promise 处理者先发回执再失败也不补第二条；回投异常不重发业务动作。
- 实时桥的 `hasPendingWork()` 覆盖申请、请求和上述双阶段投递。销毁时拒绝等待者、清除关联和监听，并移除 parentPort 消息处理。跨会话邮箱的 `SessionMessageDeliver` / `SessionMessageDeliveryResult` 由 Host 装配分流，不走 owner 命令处理者。
- 验收：同一物理号同步回执后挂起处理者，重复投递不得二次执行，收尾前不得判空闲；取消观察时扣住 ACK 和退订，原写代交接必须等待。回归场景见 `../../test/sessionResidentAttach.test.ts` 和 `../../test/sessionResidentTakeover.test.ts`。

## Child Runtime 归属（H44）

- `fork` 与 `selection_side_chat` child Runtime 由父 owner Host 创建；child 只继承父 `writeLeaseId`，不向 main Hub 申请第二份写租约，也不因“尚无 child session 记录”走 first-wins。
- child 必须在 durable commit 且 Runtime 已 materialize 后，携带 `parentSessionId`、`childSessionId`、`kind`、workspace identity/path、父 `writeLeaseId` 向 Main 登记 binding。Host 本地同时保存返回的 `bindingGeneration`，所有异步 bind/unbind/写回调按该代校验。
- child 的所有写、Cron 目标和 owner revoke 都沿父 owner admission；父 owner takeover 必须把 child binding 的执行、排队、交互和排空事实纳入 busy 判定。旧 Host/旧 binding 不能在父 lease 交接后继续写 child。
- retained detached Host 已有 child binding 时，Cron 直接复用该 Host/Runtime，先撤销 idle probe 并标记 Host work；不重复 acquire、不新建 Runtime、不 fallback 到其他 Host。binding 缺失或代际失效只返回 transient。

Main 只在原 `sessions` 表内为 child 登记临时 `childOf`，不增设独立 owner 或持久化表。`session-resident/acquire` 的严格 `writeOnly:true + childOf:{parentSessionId,parentWriteLeaseId,kind}` 分支只做继承登记；普通 acquire 不得走此分支。成功时 `writeLeaseId` 槽位承载此次绑定 generation，唯有原父代仍有效时才可写。解绑复用 `OwnerUnavailable` / `OwnerRelease`，匹配 Host、工作区、child 和原 generation。转发、Cron 路由和只读 lease 复用同一记录；不得单独接管继承中的 child。

CLI 通过 `session/bindChild` 在注册 Runtime 后、首输入前反向等待绑定。由服务按发起命令的 Worker、父会话、commandId 和一次性关联号匹配原回调，不在 Renderer 暴露绑定 API。关闭、删除或接管时封住整棵子树，按子优先顺序确认空闲，未获得释放证明不可换主。


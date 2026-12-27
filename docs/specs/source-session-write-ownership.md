# 独立 Source Server 与 External HTTP：同一 Agent 的会话写归属

## 范围与身份

- 仅在独立 HTTP 服务创建 V4 connection scope 时显式注入未包装的 `IZCodeAgentService`。Source Web、Desktop relay（包括 `peer.wrapAgent` 代理）在同一实例上共享裁决；不同实例不共享。Desktop 本地 resident、单连接 stdio、内部 Agent 直调不在此重复裁决；这不是跨进程锁。
- 会话键是 `[workspaceIdentity?.trim() || workspacePath, sessionId]`。已有可信工作区路由与 `remoteSessionId` 仍原样送往 Agent，不以可更换的传输句柄、同项目不同 cwd、命令或订阅 ID 拆分同一会话。此门不替代工作区授权。
- Source 的 owner 是服务端创建的 WebSocket attachment；同一可信 Host relay 的下游使用同一写授权，但保留各自的订阅、背压、命令来源和幂等身份。External HTTP 使用注册表每次握手签发的 lifetime，临时 observer / command scope 只拥有各自路由。即使 `clientId` 相同，新连接也不是旧 owner。信号和 Agent 引用只经进程内工厂参数传递，不改变 wire。

## 裁决与时序

```text
握手/可信 relay → scope 原有校验 → 同 Agent 会话写门（同步 first-wins）→ 原 Agent → CLI CommandInbox
                                   ├─ 另一 owner：readonly，不排队、不转发
                                   ├─ 同一 owner：复用；显式关闭/删除期间拒绝再入
                                   └─ 断线/到期：封新写 → 已进入 Agent 的调用结算 → 仅摘原租约
订阅、查询、命令核对、重放、旁路读 ───────────────────────────────→ 原有读路径
```

- 整库清理 `purgeSessionData` 和批量卸载 `releaseSessionsUnderDirectory` 只供进程内项目与 worktree 编排调用，不得从外部 Agent RPC 直接进入；即使已持某一会话写权也不代表可操作整个目录或工作区。验收中直接调用必须拒绝且不触达基础服务。
- V4 命令（包括输入、审批、控制、队列、设置、删除）、附件上传及普通会话写 RPC 共用同一门。显式创建按 `payload.sessionId`（普通创建按 `params.sessionId`）准入；无 ID 创建复用 Agent 的预留回调，取得真实 ID 后、首条输入投递前准入。空 ID、不一致目标不得进入已有会话的写路径。
- 未订阅也需准入。首写在异步转发前同步占位，失败或非接受 ACK 不单独留下写权；并发同主调用只要有成功就保留，后续拒绝不能清除既有授权。已确认删除/关闭只释放目标及仍依附该代的派生写权，不按工作区批量撤权。与本次收口范围内其他写冲突的关闭/删除立即拒绝，不新增等待队列。普通退订、查询、短 scope 清理、单次请求取消不释放活连接的授权。
- WebSocket 发起 closed/dispose 时立即封写，不等背压或退订 RPC；External HTTP 仅在连接表删除、替换、到期或退出时撤权。已交给 Agent 的操作不能靠断线假装取消，结算前竞争写立即失败而不挂起；结算后无须旧端重连、重订阅或等待运行轮结束。迟到回执不复活或释放他人租约。没有继承授权、自动重发、额外 TTL、会话数据或运行队列。

- 派生会话同样在真实执行连接上绑定：`forkAssistant`、`createSelectionSideSession` 有进程内父写权时，使用 CLI 协商的 `session/bindChild` 回调让 child 在侧聊首输入前归同一 owner。沿原写门检查冲突、注销和并发，不建立独立队列。仅有 committed ACK 不能证明曾物化，历史 duplicate 不续权。验收：同一父命令还在等待 ACK 时另一连接不能抢写已登记 child；断线按原 owner 释放。

## 连接换代与回执边界

```text
无 ID 请求 → 持库 Agent 按原命令预留 → 本次一次性回调核对工作区、cwd、远端句柄
                                       → 占真实 ID → 投递 → 原请求结算
派生命令 → 占父 → CLI 物化 → 本次 bindChild 占子 → 允许首输入 → 父请求结算
closed / 握手注销 → 同步停收并失效订阅 → 原 lease 在途计数归零后摘除
```

- 两个 Source HTTP 发布点在业务 RPC `call` 的异步调用链内绑定当前连接，`listen` 不保存调用授权。Task、Session 等进程内适配器在调用时通过 `getSourceConnectionAgent(注册的原始 Agent)` 取得同一写门，不缓存短连接、不替换服务注册；仅无外部调用上下文的后台任务沿用原入口。业务服务生成的命令保留自身幂等 ID，终端直送仍须匹配握手。直接 Agent RPC 不提供整库/目录操作；受控的项目和 worktree 编排不经过该公开入口。
- 预留不是写入凭证；回调只在发起它的调用中有效，缺失、重复、目标不符、关闭后到达均不得补发。ID 按协议原值验证，不用 trim 改写。没有 ID 时不靠 ACK 猜 owner。
- 只按对应命令的本次 `accepted` 改变授权；`duplicate` 是历史裁决，不得释放已重建会话。普通关闭仅以 `true`、永久删除仅以同目标 `deleted` 为准。绑定成功已是子会话物化事实，父 ACK 丢失不撤销该事实；直到父操作结算，关闭或断线都不能让另一个连接跨过子会话的在途写。
- 连接开始关闭即拒绝新请求；握手到期也使旧 scope 失效。已交给 Agent 的写按原调用结算，不能复活已撤销的 owner。订阅按下游连接独立替换；旧订阅 ACK、背压等待和查询完成时不得借同字符串的新路由发布或清理。Core 停服先封调用再排空 WebSocket；重复错误/关闭只注销一次。单管道 stdio 不创建 HTTP 握手或共享写表。

## 请求与派生授权的边界

```text
握手 lifetime ─┬─ 业务调用 A → A 私有门面 → 原 Agent → CLI CommandInbox
               └─ 业务调用 B → B 私有门面 → 复用同一写租约，不复用 A 的调用权
反向登记 → 核对父租约对象 → 同表记录子代 → 物化成立，等原命令结算
父关闭/删除 → 同步预检并封住仍关联的子树 → 成功摘原代 / 失败解封
```

- 调用结束撤销该次门面及异步后代。即使同连接尚有另一请求在途，旧方法引用也不得借新请求转发。无 ID 创建要在本轮预留后才能投递，接受回执须返回该 ID；派生回执的命令、类型与真实绑定须相符。不得因指定同名 ID 改绑已独立取得写权的会话。反向绑定已完成但父 ACK 丢失时，保留已建立的关联，不代替 CLI 判定命令成功。
- Source 不向 Task 让渡整个 Worker 的重启权。释放预热只对同一握手、工作区、cwd 和远端连接下仍持有的会话逐个走带 `expectedPersistence: deferred` 的关闭，不代其他连接关闭草稿。Agent 原始实例仅用于既有进程内编排；Desktop 原始 Agent 的空闲交接不经过 Source 或再次申请 resident grant。
- 只读、失权、连接关闭及明确的准入拒绝不能用历史命令查询伪装成功；传输结果未知才按原 sessionId 和 commandId 对账，绝不重新投递。

## 验收场景

1. 两条同 `clientId` 的 HTTP 握手，A 连续两个临时 scope 写成功，B 仍可读但写不抵达 Agent；A 到期/删除后 B 可写。另一个服务实例不受影响。
2. 同一原始 Agent 上 relay 包装与 Web 竞争；首写未返回时另一端已被拒绝。同一 relay 的不同下游可复用授权，另一会话可独立写；查询不抢占写权。无第三参的本地 attachment 不附加此门。
3. 未握手、伪造 clientId/来源、失败首写不持权。重连复用字符串 ID 不继承租约；旧调用排空后新连接可写，旧 scope 重复关闭不影响新权属。
4. 显式/预留创建、上传、旧写 RPC 均不能旁路既有写权；同工作区不同 cwd、不同 remoteSessionId 不得拆分 owner。删除或关闭失败保留既有授权，成功后再竞争，不主动提升观察者。
5. 同一连接并发 A/B：保存 A 的 Agent 和方法，在 B 内调用、A 结束后调用、A 的延迟分支调用均拒绝；B 自己的方法可续写。A 失权后用旧 commandId 走 Task/Bot 不能得到历史 accepted。断开请求不能把已投递的命令重发。
6. 分别走普通及 V4 无 ID 创建，预留期间断线、重复回调、换代、返回缺失或错 ID 的 accepted 均不能留下新权；一次正常创建只投递一次。显式 ID 占用时预留回调不准投递。
7. A fork B、B 侧聊 C；C 写入在途时 A 不能关闭，A 关闭在途时不能再写 B/C。关闭失败和重复删除均保留整树，成功只摘该树；先独立关闭 B 后重新取得的 B 不随旧 A 撤销。用另一个连接释放预热或重启不能关闭 A 的会话。

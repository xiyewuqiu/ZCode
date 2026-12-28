# 独立 Source Server 与 External HTTP：同一 Agent 的会话写归属

## 范围与身份

- Source Web、Desktop relay（包括 `peer.wrapAgent` 代理）与外部 API 仅在同一进程、同一原始 `IZCodeAgentService` 实例上共用会话写门，不是跨进程锁。[外部 HTTP](../../packages/server/src/entry-external-http.ts) 和[外部 stdio](../../packages/server/src/entry-external-stdio.ts) 创建 V4 connection scope 时均传入原始 Agent 和连接 owner；[内部单连接 stdio](../../packages/server/src/stdio.ts) 不传第三个参数，不启用此门。Desktop 本地 resident、内部 Agent 直调不在此重复裁决。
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

- 派生会话同样在真实执行连接上绑定：`forkAssistant`、`createSelectionSideSession` 和精确改发侧聊的 `editUserQuery` 有进程内父写权时，使用 CLI 协商的 `session/bindChild` 回调让 child 在侧聊首输入前归同一 owner。沿原写门检查冲突、注销和并发，不建立独立队列。仅有 committed ACK 不能证明曾物化，历史 duplicate 不续权。验收：同一父命令还在等待 ACK 时另一连接不能抢写已登记 child；断线按原 owner 释放。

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
- 连接开始关闭即拒绝新请求；握手到期也使旧 scope 失效。已交给 Agent 的写按原调用结算，不能复活已撤销的 owner。订阅按下游连接独立替换；旧订阅 ACK、背压等待和查询完成时不得借同字符串的新路由发布或清理。Core 停服先封调用再排空 WebSocket；重复错误/关闭只注销一次。两种 stdio 均不创建 HTTP 握手；外部 stdio 的写权绑定管道寿命，内部 stdio 不参与此写门。

## 请求与派生授权的边界

```text
握手 lifetime ─┬─ 业务调用 A → A 私有门面 → 原 Agent → CLI CommandInbox
               └─ 业务调用 B → B 私有门面 → 复用同一写租约，不复用 A 的调用权
反向登记 → 核对父租约对象 → 同表记录子代 → 物化成立，等原命令结算
父关闭/删除 → 同步预检并封住仍关联的子树 → 成功摘原代 / 失败解封
```

- 调用结束撤销该次门面及异步后代。即使同连接尚有另一请求在途，旧方法引用也不得借新请求转发。无 ID 创建要在本轮预留后才能投递，接受回执须返回该 ID；派生回执的命令、类型与真实绑定须相符。不得因指定同名 ID 改绑已独立取得写权的会话。反向绑定已完成但父 ACK 丢失时，保留已建立的关联，不代替 CLI 判定命令成功。
- Source 不向 Task 让渡整个 Worker 的重启权。释放预热只对同一握手、工作区、cwd 和远端连接下仍持有的会话逐个走带 `expectedPersistence: deferred` 的关闭，不代其他连接关闭草稿。Agent 原始实例仅用于既有进程内编排；Desktop 原始 Agent 的空闲交接不经过 Source 或再次申请 resident grant。
- `ManagedWorktrees.startNewTask` 和 `forkToWorktree` 先返回创建编号，后由原后台分支投递首命令。成功返回后只保留一次匹配原工作区、命令、client、类型和父目标的 Host worktree 投递机会，仍经原连接写门；不保留普通调用权，不把后台分支改成裸 Agent，也不等待或重发。已断开的旧连接不可借重连继续。
- 只读、失权、连接关闭及明确的准入拒绝不能用历史命令查询伪装成功；传输结果未知才按原 sessionId 和 commandId 对账，绝不重新投递。单键对账是进程内接口，公开连接只走原有订阅校验的查询。命令在途为 CLI 反向请求登记的临时地址不能因失败或历史回执变为正式地址；同代其它已确认操作不能被回滚。fork 写入父子归属前及返回后复核原父子对象。
- worktree 的一次性机会属于创建调用的异步分支，按返回前快照的原路由和命令核对。发送先消费再转发，失败不归还；检出期间已观察到 Worker 换代也拒绝。调用未返回即抵达发送口同样只能消费一次。恢复对账核对查询项的两个键及 ACK 自身命令号；原请求撤销后不得再交付回执。

## 服务写入口与编辑派生（C5）

`sessionWriteAdmission.ts` 是服务写入口门面，不持有状态。Task/Bot 与旧 API 仍使用注入的 Agent；Desktop 由 resident grant 裁决，Source 的调用域、连接写租约和子树只在 `sourceSessionWrites`，预留与派生回调只在 `sessionCreationAdmission`，物理连接的在途 nonce 只在 `sessionChildBinding`。这些检查只决定谁可以投递；输入接受、执行、排队、终态和幂等裁决仍唯一属于 CLI/runtime `CommandInbox` 及其原命令记录。不得用服务本地 busy、历史 ACK 或超时替代裁决。

### C5 收口清单

| 责任 | 唯一入口与事实所有者 | 收口规则 |
| --- | --- | --- |
| 命令准入 | `sendConversationCommandV4` → CLI/runtime `CommandInbox` | 先固定 workspace/session/command/client，再由 Inbox 以原键 admission；服务层不另排队、不制造 accepted。 |
| 幂等与重试 | `CommandInbox` 的 in-flight/live/settled 与持久查询 | 同 `(sessionId, commandId)` 只回放原裁决；仅传输结果未知才按原键查账一次，未知或错键不重投、不借新正文。 |
| owner/lease | `sourceSessionWrites` 的进程内写租约；Desktop 仍由 resident Host | 首写同步占位，成功 ACK 才提交；owner/连接封闭立即拒绝新写，在途写只结算原调用；父子 lease 按绑定对象登记并随同代树关闭。 |
| 创建/派生回调 | `sessionCreationAdmission` + `sessionChildBinding` 的一次性 ALS/nonce | 预留或反向绑定只能被发起调用消费一次；缺失、重复、错代、错目标、未确认绑定都拒绝，不能从历史 ACK 补权。 |
| 事件顺序 | 握手/可信 relay → scope 校验 → Source lease → Host/worktree gate → Agent → CommandInbox → ACK/持久事实 | 关闭/换代先封新写，再结算已交 Agent 的调用，最后摘原 lease；迟到回执不得复活、清理后继 owner 或再次投递。 |

Source connection scope 必须实际安装上述写 facade 的 `overrides`；整库清理、目录卸载、进程销毁、桌面接管和公开单键查询是 fail-closed 的维护入口，不能因 RPC Proxy 回落到原 Agent，也不能由嵌套 Task/Session 频道旁路。仅同一握手内部的 deferred 释放可逐个关闭本 owner 已持有的会话，仍逐项经过同一写门。

```text
Desktop continuous → 原 Host resident ─┐
Source / replayable → 原连接写门 ──────┼→ 服务门面：固定目标、消费本次授权 → 原 worktree gate → 当前 Worker → CLI
进程内 Task / Bot → 注入的 Agent ─────┘      无 ID 创建：先预留 → 原 owner 准入 → 首写
派生：原父路由 + 协商能力 → 签发 nonce → CLI 物化 → 同 client 反向绑定 → 首输入 → 核对真实 ACK → finally 摘 nonce
编辑被阻止：原父命令 → CLI 返回 editUserQuery / blocked / 原父 ID → 不绑定、不登记子路由
断线或换代 → 停收新写、原调用结算 → 不交付旧代回执、不重投、不改变后继租约
```

- 写前固定原 `commandId`、`clientId`、会话与工作区路由（身份、实际路径和远端句柄）；只有未提供远端句柄才走本地，空白和非法句柄直接拒绝，不重新修剪。工作区与创建目标冲突、非法 ID、跨 authority、错代回调不得转发。旧式会话写、附件和会触发审批的插件候选查询同样受保护，不能按普通读回退。纯读不争写权；目录/整库维护和进程销毁不因持有单会话写权而开放。
- 仅 `forkAssistant`、`createSelectionSideSession` 以及 `editUserQuery` 的非数组对象 payload **自有** `replacementKind === "createSelectionSideSession"` 派生。后者保留 edit 信封、行目标、CAS 和幂等键，绑定种类为 `selection_side_chat`。外部 nonce 一律去除；有绑定要求时必须在同一物理连接协商能力，不能降级。普通 edit 不能发 nonce、接受 child 或登记子路由。
- 侧聊派生成功只认原命令返回的 `createSelectionSideSession` 与非父的真实 child；fork 则为 `forkAssistant`。有绑定要求的本轮成功须同 nonce 已确认且父子路由仍有效。仅改发侧聊的 edit 可以改回 `editUserQuery / blocked / 原父 ID` 且不得已有反向绑定。无 child 的 stale/rejected 等原样返回，不能合成成功。历史 duplicate 可读原结果，但不补登记、不重新交接、不续写权；已物化后的 ACK 丢失不推翻真实绑定。
- Task/Bot 同一输入使用原命令键，只有传输结果未知才查原工作区的 `(sessionId, commandId)`，不重发。只在 Host 原有无投影配置 CAS 收到匹配命令的明确 `stale` 时，按 `revisionAtDecision` 有界改用新命令号；失权、错回执、断线或普通输入均不能借此重试。保留原生命周期、订阅和 replay 边界。

## 验收场景

1. 两条同 `clientId` 的 HTTP 握手，A 连续两个临时 scope 写成功，B 仍可读但写不抵达 Agent；A 到期/删除后 B 可写。另一个服务实例不受影响。
2. 同一原始 Agent 上 relay 包装与 Web 竞争；首写未返回时另一端已被拒绝。同一 relay 的不同下游可复用授权，另一会话可独立写；查询不抢占写权。无第三参的本地 attachment 不附加此门。
3. 未握手、伪造 clientId/来源、失败首写不持权。重连复用字符串 ID 不继承租约；旧调用排空后新连接可写，旧 scope 重复关闭不影响新权属。
4. 显式/预留创建、上传、旧写 RPC 均不能旁路既有写权；同工作区不同 cwd、不同 remoteSessionId 不得拆分 owner。删除或关闭失败保留既有授权，成功后再竞争，不主动提升观察者。
5. 同一连接并发 A/B：保存 A 的 Agent 和方法，在 B 内调用、A 结束后调用、A 的延迟分支调用均拒绝；B 自己的方法可续写。A 失权后用旧 commandId 走 Task/Bot 不能得到历史 accepted。断开请求不能把已投递的命令重发。
6. 分别走普通及 V4 无 ID 创建，预留期间断线、重复回调、换代、返回缺失或错 ID 的 accepted 均不能留下新权；一次正常创建只投递一次。显式 ID 占用时预留回调不准投递。
7. A fork B、B 侧聊 C；C 写入在途时 A 不能关闭，A 关闭在途时不能再写 B/C。关闭失败和重复删除均保留整树，成功只摘该树；先独立关闭 B 后重新取得的 B 不随旧 A 撤销。用另一个连接释放预热或重启不能关闭 A 的会话。
8. Desktop、Source 和同 Host relay 分别编辑改发侧聊：核对原 edit 命令、唯一 nonce、首输入前真实绑定及返回的侧聊 ID；blocked 无绑定且只返回原父 edit，普通 edit、数组、继承属性、相似字符串和伪造 nonce 均不能登记 child。换 client、换父代、错子 ID、缺能力、反向登记未完成即 accepted、绑定后又 blocked 均拒绝；重复查询不产生路由。
9. A 持权时 B 走 Task/Bot、兼容 RPC、插件候选或附件均不能绕过；换工作区、路径或远端句柄不能借原命令对账。错 commandId 的 stale 不重试，传输未知只查一次；已接受的 busy 输入不在服务另排队。

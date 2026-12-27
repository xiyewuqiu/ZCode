# zcode-agent 进程与连接生命周期契约

本契约约束 `packages/services/src/zcode-agent` 内的进程管理、连接作用域、Agent 服务与任务适配器。

## 公开入口与依赖方向

- `index.ts` 是浏览器安全的 agent 契约入口，只导出 `IZCodeAgentService`、协议参数/事件类型和稳定错误；`@zcode/services/zcode-agent` 公开同一入口，不导出进程管理、stdio transport、连接 scope 的运行时实现。
- Host 侧的 `ZCodeAgentProcessManager`、`ZCodeProtocolClient`、`ZCodeAgentConnectionScope`、topic relay 与 Source 写入适配器由 `@zcode/services/node` 直接装配；它们不能反向依赖 `index.ts`，避免 barrel 循环和 Node 依赖进入 Renderer。
- `zcodeAgentService.ts` 仍是服务实现 owner，但服务 descriptor 与调用方类型只经 `zcodeAgent.ts`/`index.ts` 暴露；连接 scope 只负责 attachment 路由，不复制 CLI session 事实。

CLI/runtime 仍是 session、执行队列、订阅帧和业务状态的 owner；本模块不复制这些状态，不修改共享协议。

## 唯一 owner 与 key

- `ZCodeAgentProcessManager` 是本 Host 的物理 Agent worker owner。`bindings` 保存逻辑
  workspace 到物理 `processKey` 的固定归属；`startingByWorkspaceKey` 合并同一物理 worker
  的启动 flight；`processesByWorkspaceKey` 只暴露已确认可用的当前实例；`ownedProcesses`
  保留旧树直到清理确认完成。
- 逻辑 workspace key 始终为 `workspaceIdentity?.trim() || workspacePath`。无项目本地任务
  允许映射到 `shared-local-tasks`，但该池 key 不能泄漏到 workspace identity、cwd、日志
  归属或持久化字段。一个存活物理 worker 只能有一个 protocol client。
- 连接 scope 是单个 RPC attachment 的唯一 subscription owner。其 route key 还包含规范化
  workspace path、`remoteSessionId`、topic、subscriptionId 和可信 connectionId，避免相同
  identity 下的不同真实 cwd 或远端连接互相退订。

## 启动、退出与换代时序

```text
getClient(workspace)
  -> binding flight（按 workspace key 合并）
  -> process flight（按 process key 合并）
  -> spawn / Windows Job ready + start
  -> registered ChildProcess + protocol client
  -> publish available
  -> command / subscribe

protocol close 或 root exit
  -> 同步 stopAdmission、撤销 current map、publish unavailable
  -> 唯一 cleanup flight（树快照、EOF/Job close、taskkill 或进程组收口、stderr drain）
  -> physical tree confirmed + exit diagnostics settled
  -> 删除 owned process 与旧 binding
  -> 下一次主动 getClient 才可按当前项目事实分配新 worker
```

- Root `exit`、protocol `close`、Windows helper close 可以任意先到，但只允许同一个
  `cleanup flight` 收口；迟到回调不能删除或修改下一代实例。
- 清理使用固定绝对 deadline，最多在同一 deadline 内做一次 retry。deadline 到达或
  identity/tree 确认失败时保留 `ownedProcesses` 与 binding，禁止启动替代 worker；后续
  主动请求只能重新核验这棵旧树，不能凭 root PID 或 `ChildProcess.exit` 事件推断整树已死。
- Windows 在物理 Job/tree 确认前不允许替换。PID 不是所有权证明；强杀目标必须由
  `ChildProcess` root 句柄或匹配的进程创建身份确认，未确认后代 fail-closed。
- 异常退出不自动循环重启。重连由下一次真实 `getClient` 触发，等待旧 cleanup flight
  完成；每次 cleanup 的等待、retry 与错误传播均有界。旧请求、旧 ACK、旧 stderr 只绑定
  到原 runtime instance，不得污染下一代。

## 空闲回收与忙碌保护

- 只有 plugin/mcp-status 控制泳道可走 idle TTL；chat 主泳道不因 TTL 回收。
- TTL 到期只发起 observation `workspaceCheckIdle`，不会启动 worker、续期业务租约或把
  超时当作空闲。回收前必须同时满足：无业务 pending/write/reverse request、storage startup
  已结束、operation revision 未变化、manager 没有启动/关闭 flight，且所有同 manager worker
  的最终复核仍为当前代。
- 任何执行、反向请求、写入、启动、替换或清理在最终复核前发生，整次回收作废。回收入口
  先同步 `stopAdmission` 再发起物理清理，不能在忙碌执行中误杀或重发命令。

## ConnectionScope ACK 与重连边界

- subscribe ACK 到达前的帧只暂存于该 pending owner，受帧数和 JSON 字节双上限约束；
  溢出清空整批并显式失败，不能 shift 半个逻辑帧。
- 同一连接、同一 topic 的后续 subscribe 只替代旧 pending 的本地路由；旧 ACK 必须结算，
  且只能对自己的旧 runtime route 做 existing-only cleanup。不同 connection 的 pending
  互不覆盖。
- runtime unavailable/restart 按单调 generation 失效本地 owner 和 pending。旧代迟到事件
  不得清理新 owner；冷启动的 pending 在同一次 available 事件中仍可合法完成。
- scope dispose 先按顺序提交 closed flow，再释放 owner、pending、动态 emitter 和旧
  subscription。迟到 ACK、帧、resync 或 unsubscribe 都不得重新登记 owner，也不得触发
  新 worker 启动。

## H42 命令查询工作区路由授权

- 共享 Desktop connection 不再把首次 `queryConversationCommandsV4` 的 workspace 作为整条连接的永久锁。Desktop 查询必须命中同一可信 `connectionId` 下的已登记 subscription route：session command 还必须命中该 workspace 的同一 `conversation/<sessionId>` topic；`sessionId: null` 的 workspace 级命令只能借该 workspace 的已验证 route 查询。
- 已验证 route 是 `ConnectionScope` 自己登记并仍存活的 `owned` subscription，不接受 query 入参自报 workspace 作为授权。没有 route、session topic 不匹配、或 route 属于另一个 workspace/connection 时，统一拒绝并返回 `fault.command.queryForeignWorkspace`。
- route 在查询前后都要复核。查询期间 session stopping 或 runtime restart 撤销 route 时，旧回包不得交付；同一 workspace 重新绑定 route 后才允许继续查询。
- H42-A：共享 Desktop connection 先对账 A，再建立 B 的已验证 route 对账 B，再回到 A 对账；A→B→A 三次都成功，不能因第一次查询锁死 A。
- H42-B：共享 Desktop connection 已有 A/B route 时，用未绑定的 C workspace，或用 A workspace 查询只绑定 B route 的 session，必须被拒绝；不能仅凭 `workspacePath`、`workspaceIdentity` 或 command key 放开跨工作区读。

## H44 Agent 子 Runtime 反向绑定

`sessionWriteAdmission.ts` 是无状态的服务写门面：统一命令身份、派生判定、ACK 核对与写入口保护；沿用 Source 的连接表、创建 ALS 和 `SessionChildBindingRegistry`，不新增执行队列或租约。Task/Bot 只能经注入的 Agent 投递，未知结果按原键只读对账；Host 配置 CAS 仅对匹配命令的 stale 有界重试。CLI `CommandInbox` 独占执行准入。

`zcodeAgentService` 是 CLI 反向 `session/bindChild` 的唯一准入边界。`forkAssistant`、
`createSelectionSideSession` 及自有 `replacementKind` 精确改发侧聊的 `editUserQuery` 只有在同一物理 `ZCodeProtocolClient` 已声明
`runtime/capabilities.sessionChildBinding === true`，且进程内 `childBindingAdmission`
存在时，才在原命令信封注入一次性 `residentChildBindingId`。该关联号只活在一次
`client.request` 的在途窗口内，不是命令幂等键、租约或 RPC 调用方可声明的权限。

事件顺序固定为：

```text
ALS childBindingAdmission
  -> service 清除外来 residentChildBindingId
  -> 生成 nonce，登记 (原 client, 父 session, commandId, kind, nonce) 回调
  -> client.request(command)
  -> CLI session/bindChild 反向请求
  -> service 校验同 client / 原父路由 / 原 commandId / kind / 在途且单 child
  -> 等待并执行 ALS 回调(childSessionId)
  -> CLI 返回 { bound: true }
  -> CLI 返回原命令 ACK（若编辑被阻止，跳过上述反向绑定）
  -> service 校验物化结果与已绑定 child 相同；blocked 只能命中原父且未绑定
  -> finally 摘除 nonce
```

父路由或 Worker 换代、请求结束后关联立即失效。Host 回调前后均复核原记录、父路由和物理连接，
成功后才登记 child；worktree fork 还须命中已预留的 child ID。相同反向请求只共用一次绑定，
没有完成绑定的 accepted 不能当作成功。历史 duplicate 没有本轮反向请求时只读原回执，
不再登记 Worker 路由或重做父归属交接。保留 PONR，不能靠重发恢复未知结果。
编辑改发侧聊沿原 edit 命令使用 `selection_side_chat` 绑定，真实成功结果为 `createSelectionSideSession`；原父 `editUserQuery / blocked` 只在没有绑定时成立。普通编辑不接受 child。外来字段、旧回执、同名新路由均不能代替反向登记。
有可信绑定要求而 CLI 未声明能力时，投递前拒绝；没有绑定要求的内部调用不发送关联号。

## 原始 Agent、请求授权与派生撤销

```text
Desktop 持有的原始 Agent → 私有侧表 → 当前 Worker + 原 session 路由 → 空闲交接证明
Source 注册的原始 Agent → 每次 call 门面 → 连接级写租约 → 同一 Agent
创建/派生 ALS → 入口一次消费并隔离 → 预留后单次投递 / 原 client 反向登记 → finally 撤销
```

- Desktop 端口和内部业务由原 resident 授权，探测与交接只接受原始对象，不给代理加私有能力。空闲释放前后须是同一条 session 路由；失败时保留原路由供 Host 收口，不凭同名重建的路由确认成功。
- 同一 Source authority、同一连接的跨请求写权复用，但请求授权不复用。关闭、删除按原租约关系同步封住派生子树，绑定不会覆盖同名独立租约。Task 不经重启或预热释放旁路；对账只读，不接受其他命令的回执。详见[写归属及验收](../../../../docs/specs/source-session-write-ownership.md)。
- 后台首写验收：阻塞 worktree 检出，先返回创建编号，再放行检出。仅原连接、原命令和 `HOST_WORKTREE_COMMAND` 能在返回后首次进入写门；普通异步分支、换目标、重复提交和重连前的旧分支均拒绝。无 RPC 上下文的后台工作走原入口，Desktop 仍由原 resident 装饰器准入。
- 验收：首次消费后从原 ALS 分支重入、未消费就退出后再调用、迟到或重复预留投递均失败；Worker 内部正常无上下文调用不受影响。反向请求排入微任务后撤销 nonce、Host 确认中换父或子路由、同 ID 重建后旧释放成功，均不得登记或确认新代。原始 Agent 可按正常流程交接，任一包装器不能代其取证。

## Task 文本输入归因

- `sendPrompt` 只投影本轮提供的身份：自动化（`automationId`）与闲时（`offPeakTaskId` 及可选的 `offPeakRunType`）互斥。`enqueueTaskCommand` 只接收可选的 `automationId`；未提供时不补后台身份，不从会话归属推断。
- 验收：同一会话依次提交自动化、普通 owner relay 和带 `offPeakRunType` 的闲时文本，核对 CLI 收到的 `sendText`：分别只有自动化身份、无后台身份、保留闲时 ID 和运行类型。`inputOrigin` 由 Agent 按可信连接模式注入，`web-remote-replayable` 为 `mobile`，`desktop-continuous` 为 `desktop`，不由后台身份决定。

## §13 / §4.1.0 创建、生命周期和任务终态准入

```text
创建 → 核对 workspace、原命令与目标 → 持库预留真实 ID → 原连接准入 → worktree gate → 原 Worker → 同目标 ACK
控制 → 同步固定已绑定 Worker → worktree gate → 复核原路由 → 发送 → 同代回执才可清理
CLI turn.terminal → 当前 Worker 与工作区 → sessionId + sourceCommandId → task terminal outcome
```

- 创建和派生的进程内回调只能在本次操作消费；不能传播到 Worker、后续命令或反向调用。客户端字段不能替代回调。
- 共享 Worker 的生命周期探测只观察已绑定的目标，不得冷启动、借同路径的远端或建立写权。激活与重启带工作区，停止不切换实例。释放准备态只操作原连接已登记的 deferred 会话，旧回包不清后继路由。
- 验收：错工作区创建不得预留；预留后拒写不投递；同一 nonce 重入、回调中断线、旧 ACK 和无握手 duplicate 不改变下一代。两个 queued/busy 输入连续完成或被中止时按各自 CLI 终态结算，不按最后提交的输入或无 ID 的列表 phase 推断；桌面和远控使用同一事实，不为观察另建旧订阅。


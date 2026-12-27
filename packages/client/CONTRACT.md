# `@zcode/client` 多端连接契约

依据：[中央执行与多端接入 §4.1](../../docs/specs/desktop-agent-evolution.md#41-中央执行与多端接入的验收合同目标非验证记录)。这里适配现有 `IServiceAccessor`，不新增会话控制面或 RPC 方法。

## 身份与所有权

- Surface 选择执行环境、维护同一逻辑路由的连接替换；不同远端即使路径相同也不能共享连接槽。SDK 只拥有本代 ChannelClient、订阅和传输资源。Host 校验 owner/lease 和连接身份，CLI 持有执行、准入与命令回执。摘除观察者不停止任务；内部空闲回收不属于 SDK。
- `sendConversationCommandV4` 从既有请求截取不可变 `SessionOperationIdentity`：保留实际 `workspacePath`、`workspaceIdentity?.trim() || workspacePath` 工作区键、远端 `remoteSessionId`、原 `clientId`、`sessionId`（创建桶为 null）和 `commandId`。不把连接代、可信 carrier 和请求正文混入幂等键。缺失必要身份不发送；不匹配原 commandId 的 ACK 不算成功。重试使用原信封和意图，不从草稿重建。
- 只读、接管、生命周期、恢复、帧和水位修复沿既有 Agent 服务；SDK 不授予写权限、不自行接管、不复制会话投影。重新挂接后必须重新取当前 services；同一连接中的 runtime/turn 迟到判断仍由 Host 和已有投影层负责。

## Surface 入口与重连归属

- `createSurfaceServiceAccess(target, options)` 为一个可信执行目标创建一个访问槽。`target.kind` 选 `message-port`（按代 `acquirePort(signal)`）、`websocket`（固定 `url`）或 `protocol`（按代 `acquireProtocol(signal)` 借用协议，可提供 `release`）。仅本地端口/协议可声明可选服务。目标、远端身份、授权或频道集合变化时销毁旧槽再创建；不全局按路径、URL 或 session 去重。
- `connect()` 复用当前 ready 连接；`reconnect()` 显式替换它。两者在申请传输、等待 open 或 RPC Initialize 时共享同一 Promise、同一代和同一个 ChannelClient。`current` 仅发布本代 ready 连接，不跨代改绑 services。失败不缓存；无自动重试、自动握手、自动重放或隐式接管。单次申请必须返回新传输，不能复用已释放的端口。
- 槽是共享尝试的唯一取消者。`disconnect()` 允许稍后重新连接；`dispose()` 或创建时的 `signal` 取消永久封闭该槽。取消必须立即结算所有等待者，即使获取端忽略 signal；迟到的无主端口直接关闭，迟到协议只调用其 release。旧代清理不能删除新槽。低层 `create*` 对新传输逐次换代；直连同一个 MessagePort 的兼容重复请求复用原代。`connectVia*` 仍返回 services，不带连接的 Host relay 保留原行为。

```text
Surface.connect / reconnect → 发布共享尝试 → 旧代封写、拒绝 pending、释放
  → 申请本代传输 → open / 端口就绪 → RPC Initialize → current
  → Surface 既有 hello/clientHello → 订阅与命令（不在 SDK 重放）
取消 / 换代 → 撤销尝试 → 阻断迟到资源、旧事件及成功回包 → 只清理原代
```

## 连接与事件顺序

```text
Surface 新建连接（可复用该路由的 ServiceConnectionScope，或由外部 owner 取消旧 signal）
  → 旧代封写、拒绝 pending、摘除订阅及传输 → 发布新代，禁止旧 facade 改绑
  → connecting → RPC Initialize → ready → 既有 hello/clientHello → 订阅/命令
  → dispose / abort / 传输失败 → closing → closed（一次）
```

- `createProtocolServiceConnection`、`createMessagePortServiceConnection`、`createWebSocketServiceConnection` 返回带 generation、state、onDidChangeState、onDidClose、capabilities 和 dispose 的连接；`connectVia*` 兼容入口走同一路径，仍返回 services。generation 在 SDK 实例内单调分配，既不是 Host 的 connectionId，也不是 Runtime 的 generation。WebSocket 在等待 open 时就占用本代，取消或换代不能让慢 open 反向发布。
- RPC ready 不是会话已初始化、可写或空闲。`capabilities` 在收到并校验现有 `helloConversationV4` 之前为空；之后只暴露本代冻结的 Host 连接标识、模式、投递档与能力。`desktop-continuous` 对应 `continuous`，`web-remote-replayable` 对应 `replayable`。不从代理、URL 或 Surface 称谓猜能力，缺失或非 true 的可选布尔位不得当作支持。可选服务代理仍由已有 attachment 能力选项开启。
- 协议借用方负责通过 signal/dispose 告知终止；SDK 创建的 WebSocket/MessagePort 还响应底层关闭或错误。释放不得发送停止任务、重新订阅或重放命令。WebSocket 保留原生 onClose 回调，但必须先封写和拒绝 RPC。

## D19：已接入的连接边界与验收（未执行）

Desktop 本机、远端和设置端口经 `createMessagePortServiceConnection`，独立 Web 经 `createSurfaceServiceAccess`；两者复用 `bindProtocol → RemoteServiceAccess`。Host 直接构造的透明 relay 不替下游做能力或写权裁决。

```text
取传输 → 等 Initialize → 发布本代 → hello 确认能力 → 原目标调用一次
断线/取消 → 同步撤掉本代槽位、封写 → 结算 RPC 和就绪等待 → 释放传输 → closed
只读 → 原路由重订阅合法 ACK → 同路由重新确认 owner → 解除拒写
```

- 在获取、open、Initialize、ready 各阶段取消或断线；在关闭、释放或原生 close 回调里立刻再次连接。旧等待必须拒绝，重入者共享新尝试，旧回调、旧帧、旧清理及已退订的同轮监听均不能影响新代。WS 已离开 OPEN 时新调用不发送；无效二进制 RPC 报文不能让初始化或在途调用永久等待。取消和换代不通知旧原生 close。
- 在两种入口用缺位、false、非布尔值和 true 对照：仅严格 true 创建显式可选频道。未确认所需能力时，受保护写入、启用独立 Plan、非空 Gen UI 上下文、Hook 审核、输入预测及只读热分页不得发送或静默降级；普通分页不受影响。握手认证主体不得在同代漂移。已交付的写入即使断线也不自动重试。
- 以同一身份的空白变体、空身份回退、同目录不同远端、同项目不同 worktree 做对照。命令身份、拒写和实际 RPC 使用同一规范化目标；不改写真实目录，不以远端连接号代替工作区。NUL、非法标识在本地拒绝。逻辑会话拒写不能靠换目录绕过；权限查询合并、重绑确认和退订还须匹配实际目录及端点。畸形 ACK、旧权限查询或旧接管回包不得解除或覆盖新屏障。

### D19 续：断线回收与命令结果（验收要求，未执行）

- Desktop 远端换绑调用 `dispose(业务错误)` 时，同时挂起普通 RPC 与两条 V4 写入。普通 RPC 与关闭通知保留原业务错误；每条写入单独返回 `connection_closed`，携带原因为 `cause`、本代与原操作身份。Initialize 前或旧代理新调用为 `not-started`，已投递或成功响应尚未交付为 `unknown`，均不自动重试。已收到的服务端业务拒绝原样返回，不用错误文案推断断线。
- 关闭时先摘槽、封写、结算本代 RPC 与订阅，再通知 `closing`、释放、通知 `closed`。在 `closing` 中退订或重连不能漏发已登记订阅的最后一次 `EventDispose`，也不能取消在途命令。WebSocket 已退出 OPEN 但尚未分发 close 时不能继续发布或复用该代；原生回调只归原代。

- 直连 Desktop：`createMessagePortServiceConnection` 与 `connectViaMessagePort` 重复收到同一物理端口、相同频道/约束、同一 signal/scope，复用唯一连接和 services，`start` 一次；不是独立租约，任一显式关闭都终结该端口。不同约束、跨槽借用、构造中重入或复用关闭端口均拒绝，不启动第二个 client，不撤销现任。不同端口、不同 WS 槽仍各自隔离，不按 URL、路径或用户全局共享。
- 先取消 A、再让 B 拿到端口并发布、最后 A 返回同一端口：丢弃 A 但不关闭 B；若 A 返回的是无人绑定的新端口，关闭一次。WS 复用前已进入 CLOSING，且关闭监听同步 `connect()` 时只创建一代。旧 services 可继续拒绝请求，但关闭后不再保留传输、释放回调与 Surface 登记引用。

## 错误与验收场景（不是通过记录）

- H42：`clientId`、`commandId`、非创建命令的 `sessionId`、显式提供的 `remoteSessionId` 和创建时可选的 `payload.sessionId` 均按 V4 `opaqueProtocolIdSchema` 校验。空串、首尾空白或任意位置的 NUL 在发送前以 `invalid_operation_identity` / `not-started` 拒绝，RPC 调用次数为零。合法标识（含内部空格）原样往返，不 trim 后再匹配。创建桶仍要求信封 `sessionId === null`；工作区键的 trim 与路径回退规则不变。hello 的 `connectionId` 同样校验，非法时以 `invalid_hello` / `not-started` 封闭该代，不发布能力。

- `ServiceConnectionError` 携带 code、generation、outcome、retryable；会话命令的连接错误另带原 operation。连接关闭、取消、换代分别为 `connection_closed`、`connection_aborted`、`stale_connection`。未发出为 `not-started`；已经交给传输却未收到有效回执为 `unknown`（含 `invalid_command_ack`），不得自动重试。身份非法和缺失能力分别为 `invalid_operation_identity`、`capability_unavailable`。保留上层显式传入的业务断线原因和服务端结构化错误。
- 同一槽并发 `connect/reconnect`，分别在取端口、WS open、Initialize 前重入，必须只分配一个传输；ready 后并发重连只替换一次。新代发布前 `current` 为空。独立槽即使路径相同也不互相关闭；出错后显式重连得到新代。
- 获取前、等待时及 ready 后取消；迟到端口不得 start，迟到协议只 release 一次。旧 open/Initialize/ACK/事件不能影响下一代；旧 WS 取消或换代后不再触发原生回调。Initialize 前退订不得补发。重复 dispose、error 后 close 只终结一次；ready/closing/closed 回调同步重连不得复活旧代或清掉新代。
- 等待 Initialize 的 RPC、closing 回调内或旧代理发起的新调用为 `not-started`，已交给传输但断线、成功响应尚待交付时换代为 `unknown`。命令逐条携带原身份；同 ID 但不符合 `commandAckSchema` 也算 `invalid_command_ack`，合法 rejected/stale/duplicate 等仍按 ACK 交付。服务端业务拒绝不改写成传输错误。
- 并发 hello 只在飞共享，不缓存时钟。畸形 hello、空连接标识或同代身份/投递档漂移为 `invalid_hello`；显式要求的能力未确认不得发送命令，握手确认缺失则封闭本代。关闭清空能力。覆盖只读拒写；恢复只通过 `queryConversationCommandsV4`、生命周期、重新订阅/快照修复核实，不根据连接错误推导任务失败。

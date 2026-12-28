# External API Control Plane 规格

> 状态：HTTP、stdio 与共用 dispatcher 已接入（Wave 3.7，2026-12-28）。§8 是验收场景，§10–11 是补充条件，不是运行记录。公开方法、版本与未开放范围见[稳定外部 API](./stable-external-api.md)。

## 1. 范围与不变量

本规格只定义 [server 适配层](../../packages/server/src/external-api/)如何接入已有控制面。单帧兼容见[共享线协议校验](./shared-wire-validation.md)，写权与命令裁决分别见 [Source 写归属](./source-session-write-ownership.md)和[命令准入](./command-admission.md)。

- 会话、命令、队列、审批、输入、事件事实的唯一所有者仍是既有 Agent/runtime 与 CLI `CommandInbox`。
- 外部 API 只负责认证、工作区授权、请求 schema、能力裁剪、路由生命周期和对外投影。
- 每个外部写操作都构造原始 V4 `CommandEnvelope`，调用 `sendConversationCommandV4`，继续经过 `sourceSessionWrites`、现有 session admission 和 CLI `CommandInbox`；外部适配层不得直接写 session store、queue、permission broker 或 event log。
- `queue/*`、`approvals/respond`、`input/send`、会话生命周期写入共享同一条命令准入路径，不得添加第二套队列、租约、成员表、命令账本或 accepted 缓存。
- 外部事件正文唯一来自 `readSessionEvents`。订阅管理器只能持有 cursor、去重 ID 和生命周期信息，不缓存事件事实。

## 2. 状态所有者与依赖方向

```text
HTTP（loopback + Bearer）/ stdio（独占管道）
  → external-hello / 固定能力快照
  → 公开方法与能力复核 → 原始目标预检 → 参数 schema 与附加能力检查
  → 工作区授权 → terminal-client connection scope
  → IZCodeAgentService.sendConversationCommandV4
  → sourceSessionWrites / 既有 sessionWriteAdmission
  → CLI/runtime CommandInbox
  → ACK 与持久命令事实

读与订阅：
transport → existing-only observation → subscribeConversationV4 冷挂接
         → readSessionEvents → runtime epoch / session generation 校验
         → 外部投影 → HTTP SSE 或 stdio NDJSON sink
```

| 状态或事实 | 唯一所有者 | 外部 API 允许做什么 |
| --- | --- | --- |
| 会话生命周期、标题、状态、revision | Agent/runtime 与既有持久化 | 通过公开 read RPC 读取；通过 V4 命令请求变更 |
| 命令 admission、幂等、in-flight、settled | CLI/runtime `CommandInbox` | 发送原键命令；对未知传输结果按原键查询既有事实 |
| 会话写 owner/lease | `sourceSessionWrites`（同一原始 Agent 的共享门） | 使用当前 connection lifetime 作为 owner；不复制 lease |
| queue 状态与执行 | CLI/runtime 命令处理 | 以 queue 命令进入同一 `CommandInbox`；不在 server 保存队列 |
| pending approval / interaction | Agent/runtime 与 permission broker | 读取投影；以 `resolveInteraction` 命令响应 |
| 事件日志与 seq | Agent/runtime `readSessionEvents` | 分页读取、连续性校验、投影后传输 |
| 外部 connection / subscription | transport registry / subscription manager | 管理连接 TTL、cursor、sink 和清理，不冒充业务事实 |

外部 adapter 不得绕过服务公开入口导入 Repo、Service 实现细节或 CLI 内部状态。需要写入时只调用公开 `sendConversationCommandV4`；需要事实查询时只调用已有 read/query RPC。

## 3. Connection lifetime 与工作区身份

### 3.1 HTTP

- 仅允许 loopback listen host；非 loopback 配置必须拒绝启动或拒绝请求。
- `/v1/hello` 创建握手连接，服务端签发不可预测的 `connectionId`，把能力、协议版本和 server version 固定在 ack 中。
- 注册表保存连接快照和绝对 TTL。替换、删除、到期和 server dispose 都 abort 原 lifetime；不得让新握手继承旧 connection 的写权、scope、订阅或取消信号。
- HTTP `/v1/rpc` 使用已注册 connection；缺失或到期返回结构化 `connection_not_found` / `connection_expired`。
- HTTP `/v1/events` 只建立同一 connection 下的 SSE sink；SSE 断开、abort 或连接到期清理该 connection 的订阅与 observation。
- 所有 HTTP 路由都要求 Bearer token。token 使用常量时间比较；不能把 workspace 或 client 自报字段当作授权凭据。

### 3.2 stdio

- 首帧必须是 `external-hello`，之后只处理该单连接的 NDJSON 请求。
- stdin EOF/error、stdout close/error、dispose 都 abort 单连接 lifetime；stdout 只写协议帧，普通日志不得混入 stdout。
- 请求处理按到达顺序串行 admission；响应和事件帧共用串行写队列，不能交叉破坏 NDJSON。
- stdio 不使用 HTTP connection registry，也不与其他连接共享 transport owner；业务写仍进入同一 Agent/runtime admission。

### 3.3 workspace identity

- workspace key 统一为 `workspaceIdentity?.trim() || workspacePath`，用于匹配、去重、缓存、队列和请求关联。
- `workspacePath`、`workspaceIdentity`、`remoteSessionId` 由宿主可信配置和既有路由提供。客户端 target 只能作为请求候选，不能提升 allowlist 或伪造远程身份。
- 远程目标必须同时匹配既有 path、identity、remoteSessionId；本地目标只能匹配宿主允许的 path。不同 cwd、不同 identity 或不同 remoteSessionId 不能互相借用会话。
- 显式 session target 在读、观察或写入前必须通过 existing-only 查询确认归属；未知 ID 不得被当作当前工作区会话。
- `sessions/list` 也只观察现有 runtime；外部列表请求不得为了读取摘要冷启动新的 Agent。

## 4. Handshake、能力与 handler availability

- 客户端首帧声明最高协议版本、可接受的最低版本、clientId 和能力集合。
- 服务端按双方版本区间协商，结果不得高于实现支持的固定上限；低于双方下限返回 `incompatible_protocol`。
- `capabilities` 是服务端当前实际可用能力的上限；`enabledCapabilities` 是客户端声明与服务端能力的交集；未知客户端能力进入 `unsupportedCapabilities`，不能使 handler 获得额外权限。
- 握手成功后能力快照固定。请求不得通过 params 改变 enabled capability；握手时组内 handler 或参数、结果 schema 不全，不公布该组。
- 每次请求仍复核方法与能力。未登记的方法、缺少当前方法的处理函数或声明的能力不符，返回 `method_not_found`；方法仍在但组不可用、未启用或版本不足，返回 `capability_unavailable`。
- 核心方法 `server/info` 无需能力。其余方法各有一个主能力组；首输入与带 `eventEpoch` 的续读还要在创建 scope 前复核附加能力。

Wave 3.7 对照：[稳定外部 API §2.2–2.4](./stable-external-api.md)定义公开合同；[dispatcher](../../packages/server/src/external-api/dispatcher.ts)按以下分组检查，不把 [server 扩展](../../packages/server/src/external-api/types.ts)当作 shared 默认能力：

- `sessions.read`：`sessions/list`、`sessions/read`。
- `sessions.write`：仅 v2 的 `sessions/create`、`sessions/stop`、`sessions/compact`；创建带首输入另需 `input.write`。
- `sessions.rename`：`sessions/rename` 单独授权，不从 `sessions.write` 推导。
- `sessions.resume`：`sessions/resume`；事件读取或订阅带 `eventEpoch` 时也需此能力。
- `commands.read`：命令事实查询。
- `queue.read` / `queue.write`：队列投影及 queue edit/reorder/delete/sendNow/setAutoDrain 命令。
- `interactions.read` / `interactions.respond`：读取公开交互、回答非敏感用户输入。
- `approvals.respond`：独立授权的权限审批回答，不由 `interactions.respond` 授予。
- `events.read` / `events.subscribe`：事件分页与订阅/取消。
- `input.write`：文本输入投递。

## 5. 写入、队列、审批与幂等

### 5.1 唯一写路径

handler 从请求中取得原始 commandId（缺省时仅按协议规则生成一次）、sessionId、type、payload 和 baseRevision，补入握手绑定的 `clientId` 与服务端 `issuedAt`，解析为 V4 `CommandEnvelope`，随后只调用：

```text
handler → sendConversationCommandV4 → sourceSessionWrites
        → sessionWriteAdmission / child binding admission
        → Agent / worktree gate → CommandInbox
```

不得从 handler 直接调用队列 Repo、session store、permission broker 或事件写 API。审批响应必须是 `resolveInteraction` 命令；queue 写必须是现有支持的 V4 command type；输入必须是 `sendText` 命令。外部 adapter 不得按 HTTP/stdio 各自实现一条写路径。

### 5.2 owner、lease 与关闭

- Source HTTP connection lifetime 是写 owner；每个临时 command/observation scope 只管理自己的路由，不能替代 transport owner。
- `sourceSessionWrites` 在首个写进入 Agent 前同步占位；只有对应 ACK 明确 accepted 才提交 lease。失败、rejected、stale、failed 或未知结果不单独留下新 lease。
- owner abort、连接替换、TTL 到期或 dispose 立即封住新写；已进入 Agent 的调用继续按原调用结算，迟到 ACK 不能复活旧 owner、清理新 owner 或修改后继 lease。验收时在释放首个临时 scope 后、同一握手再次写入前验证另一握手仍不能抢写。若关闭的是 owner，在途调用排空前仍拒绝竞争写，Agent 正常结算但已关闭的 scope 向调用者报告 `fault.connection.closed`。
- 不新增等待队列。不同 owner 竞争写必须快速拒绝；同 owner 的临时 scope 可以复用既有 owner lease。
- 成功且明确针对目标的 close/delete 才释放对应会话或已绑定派生树；失败和 duplicate 不释放既有授权，不按整个 workspace 批量撤权。
- 派生会话只使用既有 child binding admission，沿父 owner 登记和关闭；不得新增成员表或外部 child lease。

### 5.3 幂等、查询与重试

- 幂等主键为既有 `(sessionId, commandId)`；create 使用既有 create admission 规则和实际 payload sessionId。
- commandId、clientId、sessionId、workspace route 按协议原值校验，不 trim 改写，不借用相似字符串。
- `accepted`、`duplicate`、`noop`、`rejected`、`stale`、`failed` 只由 Agent/runtime 和 `CommandInbox` 裁决；server adapter 不制造 accepted，也不缓存第二份 settled 事实。
- 只有传输结果未知时，才允许用原 workspace、sessionId、commandId 查询既有命令事实一次；查询未知、错键、错误或无法确认时返回 unknown/handler failure，绝不自动重投。
- 明确准入拒绝、失权、连接关闭、错 ACK 或非目标结果都不能被历史命令查询伪装成功。
- ACK 必须与原 commandId、clientId、sessionId、命令类型及派生绑定相符；创建必须返回合法实际 sessionId，首输入必须匹配原 inputId，审批必须匹配 interactionId/clientId/optionId。
- 修复原因（2026-12-28）：同号 ACK 和合法空 result 本身不能证明目标。`external:` 信封 → `CommandInbox` 新裁决在原 ACK 加 `externalBinding`（clientId、原 sessionId 桶、命令类型；stop 带原执行号，交互带 interactionId）→ 原在途/结算条目 → 直接响应或原键查询。重放只沿用原绑定，不按后来请求补造；非外部 V4 和旧记录仍可解析，但缺绑定的 accepted/duplicate 不能对外确认为成功。明确业务失败不升级为未知。
- `resolveInteraction` 仅实际送达才返回 `resolvedBy`，不把迟到的空回执当作审批成功。直接提交须核对交互号、握手身份和原选项，查询只核原键、绑定、合法选项和裁决身份，不推断原回答。外部响应不投影内部绑定或回答。stop、compact 等普通控制允许匹配绑定的空 result。未开放派生写法；拒绝派生类型、派生结果及混入绑定内的 child 字段，不用内部 child 登记代替外部成功凭证。
- `resolveInteraction` 结果仅在会话桶且 `resolvedBy.clientId` 逐字等于握手绑定的 `external:<clientId>` 时才可确认。显式 `optionId` 必须是合法原键且不是模式切换；直接回执还须与已核验的原命令选项一致。`commands/read` 仍只传原键，无原始正文时不推断交互或选项，归属不符返回 `unknown`，不得查询第二次或重投。

## 6. 读取、订阅与事件时序

### 6.1 read

- `sessions/read`、`queue/read`、`interactions/read`、`commands/read` 只走已有 read/query facade，不争写权，不复制内部状态。
- 任何 read result 都必须验证 workspace identity、remoteSessionId、sessionId 和 runtime generation；响应不匹配时返回 `invalid_response`。
- 对外 payload 使用白名单 projection，不能透出内部 permission、用户输入凭据、服务地址或未稳定字段；未登记的事件类型不得回传原始 payload，必须以空 payload fail-closed。

### 6.2 events/read

- 事件页从 `readSessionEvents` 读取，按 afterSeq/limit 返回连续的外部 event projection。
- 分页与订阅在同一出口投影 `turn.started`。保留合法轮号、普通输入正文和能原样提交给 `sessions/stop` 的 `foregroundExecutionId`；`inputVisibility: "model-only"` 不输出正文，非法执行 ID 不改写、不补位、不输出。不得回传 originMeta、附件或其他内部字段。验收两种出口的完整事件、关联键与顺序相同，原始事件不被修改。
- adapter 可以对 CLI 尾页做有界恢复窗口，但不能无限扩窗、缓存正文或合成缺失事件。
- 出现 seq 缺口、重复 seq 对应不同 eventId、错误 session/epoch/delivery kind 时返回 `event_gap` 或 `invalid_response`，交由客户端重新从明确 cursor 恢复。
- event seq 是持久事件日志的 seq，不是 V4 frame seq；adapter 不把动态 frame 伪装为外部事件事实。

### 6.3 events/subscribe

```text
订阅请求 → connection / workspace / session existing-only 校验
        → 注册 runtime/session/frame listeners
        → subscribeConversationV4 冷挂接并校验 initial snapshot
        → 读取 readSessionEvents(after cursor)
        → 连续 seq 校验与白名单投影
        → sink.emit 完成
        → 仅在 emit 成功后推进 cursor / seen IDs
```

- subscription manager 每个订阅只有一个轮询循环；前一帧 sink emit 未完成时不得并发读下一页。
- 初始 snapshot、runtime identity、log epoch、session lifecycle 和 generation 必须属于当前 observation；旧代 ACK、旧 frame 或旧订阅不能发布到新连接。
- `max_events`、`max_duration`、poll error、connection abort 和 unsubscribe 都完成确定的 closed frame 或静默清理规则；背压不能借助无界内存队列解决。
- unsubscribe 必须校验同一 connectionId；一个 connection 不能关闭另一个 connection 的 subscription。
- 订阅管理器只持有 cursor、seen IDs 和生命周期状态，不保存事件正文、不复制事件日志、不形成第二个事件 owner。

## 7. Runtime generation、stale result 与错误

- 每次 observation/write scope 记录发起时的 runtime epoch/generation。调用完成后复核当前 generation；换代、unavailable、stopping、faulted 或 unloaded 时拒绝旧代结果。
- 旧 scope 的迟到 ACK、查询、初始 snapshot、event frame 或 cleanup 不得借重用的 connectionId、sessionId、subscriptionId 或 upload/command ID 影响新代对象。
- transport 关闭与业务命令取消分离：关闭停止等待外部响应并阻止新写，但不能把已交 Agent 的命令伪装成取消或自动重发。
- 对外错误必须是稳定 code/message/details 结构；内部异常正文、凭据、路径敏感信息和未稳定 runtime 细节不得泄漏。非法请求只能回显已通过 request-id schema 的合法 id。

## 8. 验收场景

1. HTTP/stdio 未握手请求被拒绝；错误响应仍是合法外部 error frame，stdout 不混入日志。
2. 非 loopback HTTP、缺 Bearer、错误 token、过期或被替换的 connection 全部拒绝；新握手不继承旧 connection 的写权与订阅。
3. 两个连接使用同一 clientId 写同一会话：首个 owner 的临时 scope 连续写入，第二个连接可读但写快速拒绝；首 owner 到期/删除后第二个连接才可竞争。
4. 同一原始 Agent 的 HTTP、stdio 或可信 relay 都仍调用既有 `sendConversationCommandV4`，不产生 server-local queue、lease、member 或 settled table。
5. queue edit/reorder/delete/sendNow/setAutoDrain、input/send、approvals/respond 和 sessions 写入都能在调用链中看到同一 V4 envelope → source write gate → `CommandInbox` 路径。
6. 相同 `(sessionId, commandId)` 重复请求只得到原有裁决；传输未知只按原键查询一次，未知或错键不重投、不借新 client 或新正文。
7. 失败、stale、rejected、关闭前 abort 不产生新 lease；已交 Agent 的命令仍正常结算；旧迟到 ACK 不影响新 owner。
8. 远程目标缺任一 path、identity、remoteSessionId，或 workspace identity 与 session 返回值不一致时拒绝；不同 cwd 不能绕过 workspace authorization。
9. `events/read` 只返回来自 `readSessionEvents` 的连续投影；缺 seq、错 epoch、错 session 或重复 seq 冲突时报告 gap/invalid response，不合成事件。
10. `events/subscribe` 在 sink 背压期间不并发读取、不推进 cursor；unsubscribe、连接断开、runtime 换代和达到上限后按规则关闭，旧 frame 不发布到新订阅。
11. 按 §4 区分未知方法（`method_not_found`）与已登记方法缺能力（`capability_unavailable`）。例如撤下 `queue/sendNow` 后，旧连接调用仍在的 `queue/delete` 也不能通过；版本不足或缺少续读能力同样不得中途提权。
12. 创建、停止、压缩、审批和派生命令的 ACK 目标、commandId、clientId、sessionId 与 interaction/child binding 不匹配时不得把响应当作成功。

## 9. 非目标

本适配层不提供跨进程锁、独立任务队列、外部 session store、公开单键命令账本、整库/目录维护、进程销毁、第二套 permission broker 或新的共享协议版本。任何新增能力必须先扩展共享契约与本规格，再在 handler availability 和既有 admission 中接线。

## 10. 当前实现闭合合同（2026-12-27）

本节只落实已有合同中已确认的安全缺口，不增加新的方法、能力组、传输或权限：

- 外部目标回包必须逐字匹配请求的 `workspacePath`、`workspaceIdentity?.trim() || workspacePath`、`remoteSessionId` 和 `sessionId`。服务端不能因 identity 相同而接受不同 cwd，也不能接受缺失的远端 endpoint；定向 `listSessions`/scope 查询统一带 `runtimePolicy: "existing-only"`，不会为查账冷启动 Agent。
- 请求方的 workspace identity/path/remoteSessionId 在适配层只校验、不归一化；首尾空白、改写后的身份和错误端点均拒绝。共享 schema 的兼容投影不能成为把目标改投另一工作区的理由。
- stdio 行大小上限必须在入口校验为正的安全整数；无效配置启动即拒绝，避免 NaN/零值改变 NDJSON 边界。
- 订阅和队列/审批仍沿原有 handler、能力组、scope、`sendConversationCommandV4`、`CommandInbox` 和 `readSessionEvents` 路径；上述目标核验与脱敏收窄不能绕过既有 owner/lease、CAS、背压、cursor 或一次性查账规则。
- runtime 明确返回 `failed` 的写 ACK 是已知业务失败，客户端不得将其包装成传输未知、自动查询或重投；只有超时、断线、无 ACK、错键或无法确认的结果才保持 `unknown`。

验收矩阵第 2、3、6、8、10、12 项补充检查：错 cwd/缺 remoteSessionId、空白 identity、无效 stdio 上限、明确 failed ACK 和 existing-only 目标均被拒绝或保留已知失败，且不新增 queue/lease/settled/cache 状态。

## 11. 适配层原值校验补充合同（2026-12-27）

本节只闭合共享 schema 会改写原值所暴露的适配层缺口，不修改 `packages/shared/**`，不增加方法、能力、状态或传输：

- `externalApiWorkspaceTargetSchema` 的兼容解析不能证明调用方提交的 workspace target 原值未被改写。dispatcher 必须在调用 `handler.paramsSchema.safeParse` 之前，对原始 `params.workspace` 做 fail-closed 检查：对象形状、`workspacePath`、显式 `workspaceIdentity`、`remoteSessionId` 必须保持协议允许的原串；显式 identity 不得为空或带首尾空白，`remoteSessionId` 不能缺少配套 identity。失败返回 `invalid_request`，不得创建 scope、读取会话或写入命令。仅含 identity 的合法原串仍是本地候选，不能借用同路径的远端绑定；本地未授权、远端身份不符或端点过期均返回 `workspace_forbidden`。
- 原值预检只负责拒绝被 schema trim 或其他适配逻辑改写的目标；通过后仍须执行 handler 的 schema、workspace allowlist、existing-only、能力 gate、session response 和 runtime generation 校验。预检不能替代 `assertSessionTarget`，也不能放宽任何既有 capability 或 owner/lease 边界。
- session response 与 Web attachment route 的 identity 比较必须逐字进行。canonical key 仍可按 `workspaceIdentity?.trim() || workspacePath` 计算用于稳定索引，但请求/回包目标不可先 trim 后接受；缺失显式 identity、改写 identity、错误 path、错误 remoteSessionId 或错 sessionId 均为 `invalid_response`/目标变更。
- HTTP 与 stdio 共用同一 dispatcher 预检和 handler，不能在 transport 层另实现一套目标归一化；`failed` ACK、unknown 对账、脱敏、existing-only、能力快照和订阅背压规则保持不变。

验收补充：原始 `workspaceIdentity` 带首尾空白、会被 schema 改写的 identity 或仅有远端句柄的请求均在进入 handler 前失败；未绑定本地身份、缺失远端 endpoint 的远端目标或旧端点不能通过白名单。两类失败均不创建 scope、服务调用次数为零；合法已授权原值仍按同一命令入口和同一观察事实源处理。

## Wave 3.7 静态对照

- **场景 3–5**：[HTTP](../../packages/server/src/entry-external-http.ts) 和 [stdio](../../packages/server/src/entry-external-stdio.ts) 各自把本进程的原始 Agent 和连接寿命传入 [connection scope](../../packages/services/src/zcode-agent/zcodeAgentConnectionScope.ts)。同一写门不表示不同进程共享租约，也不证明所有 relay 都绑定同一 Agent。
- **场景 6、12**：[handlers-support.ts](../../packages/server/src/external-api/handlers-support.ts) 从公开交互投影校验回答；[handlers.ts](../../packages/server/src/external-api/handlers.ts) 仍由 `submit` 投递，直接回执与 `commands/read` 共用 `confirmedReceipt`。查账没有原始回答，不能据此证明选项匹配；派生命令不是公开方法。

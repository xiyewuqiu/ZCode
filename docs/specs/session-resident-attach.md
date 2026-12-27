# 会话常驻注册表与第二窗口只读 attach（Wave 2 最小正确切片）

关联：`docs/specs/desktop-agent-evolution.md` §7「会话常驻 server / 只读会话旁路（原 1.4）」。
本规格交付最小正确切片：**main 会话常驻注册表 + 第二窗口只读 lease 的协议与路由 + owner Host
转发 + 订阅生命周期/清理**；完整 daemon 常驻与断线自动恢复不在本切片内，见 §9。
显式跨窗口写接管见 §12（不自动升级只读订阅者）。

## 1. 问题与目标

原始问题（下文 A/B 表示租约主体，不再要求每个主体都启动物理 CLI）：每个桌面窗口各自持有一个 window-scoped Host 与其启动的 CLI；v4 会话帧只在
`owner Host ↔ owner 窗口里启动的 CLI` 之间流动。`packages/desktop/src/main/broadcastHub.ts`
只转发通用广播和 opaque claim，不承载会话事件。因此第二窗口无法在不伪造数据源的前提下
只读查看已存在会话。

本切片目标：

1. main 侧建立唯一 `SessionResidentHub`：记录 `sessionId → 拥有它的 window/Host、
   workspaceIdentity、只读订阅者、写 owner/lease`。不保存任务元数据、消息投影或第二条会话状态。
2. 第二窗口对已存在会话只能申请**只读 lease**：订阅会话事件/投影帧与只读查询；
   不发送输入、不审批、不写设置。写接管仍由 owner/lease 决定，只读订阅者不能升级为写。
3. 跨窗口只读传输复用现有 v4 物理帧格式（`ConversationTopicWireCandidate`，即
   `v4/conversation/frame` 的同一套序列化），不新增第二套投影、事件或 delta 类型。
4. owner 窗口关闭/离线时，只读订阅者收到明确的不可用通知；不伪造数据、不自动夺取写所有权。
5. 全部动作有明确归属、幂等键、失败关闭语义与清理路径，不依赖超时掩盖同步问题。

## 2. 唯一所有者与数据模型

### 2.1 所有权

- **唯一所有者**：`packages/desktop/src/main/sessionResidentHub.ts` 的 `SessionResidentHub`。
  Host 内的 `sessionResidentBridge` 只是传输/生命周期适配器，不保存跨 Host 权威状态，
  不缓存第二份任务/会话投影。
- Host 进程不感知自己是否 owner：main 根据接收消息的 `child` 反向归属 `hostId/windowId`。

### 2.2 main 注册表记录

```text
SessionResidentRecord
  sessionId: string                    // 主键（与现有 sessionRoutes 口径一致）
  workspacePath: string
  workspaceIdentity?: string           // 身份隔离 key = identity?.trim() || path
  ownerHostId: string                  // 拥有 CLI 会话的 window Host
  ownerWindowId: number                // Electron webContents id（窗口生命周期归属）
  writeOwner: {                        // 现有 owner/lease 语义的显式记录
    leaseId: string
    ownerHostId: string
    acquiredAt: number
  }
  readonlyLeaseIds: Set<string>        // 只读订阅者 lease
```

```text
ReadonlyLease
  leaseId: string
  sessionId: string
  workspacePath / workspaceIdentity?
  ownerHostId: string
  subscriberHostId / subscriberWindowId
  state: "pending-owner-subscribe" | "active"
  ownerSubscriptionId?: string         // owner Host 上独立 base 订阅返回的 v4 subscriptionId
  acquireRequestId: string             // subscriber 侧 acquire 请求幂等/关联
  createdAt: number
```

- 写 owner/lease 在首个 Host 对 `sessionId` 执行 `acquire` 时建立（main 单线程 first-wins）。
- `writeOwner.leaseId` 在显式跨窗口写接管（§12）成功时原子更换为新 owner 的 leaseId。
- 只读 lease 每个订阅请求独立一条，owner Host 为每条 lease 建立一条**独立 base 订阅**
  （独立 `connectionId = session-resident:<leaseId>`），因此某个只读订阅断开/重连不会替换
  owner 窗口自己的订阅，也不会影响其他只读订阅者。
- 不存在第二份任务状态：注册表只存归属和 routed lease 元数据，不存 rows/deltas/task meta。

## 3. 协议（新共享模块）

新增 `packages/shared/src/session-resident/index.ts`，通过 `@zcode/shared/session-resident`
公开（不修改既有 `zcode-protocol-v4` 的帧/订阅/命令 schema；消息信封独立命名空间
`session-resident/*`，由 Host/main 在既有通用消息校验之前自行分流，避免改动旧协议联合类型）。

复用既有 v4 类型：

- 订阅 ACK：`v4ConversationSubscribeResultSchema`
- resync 结果：`v4ConversationResyncResultSchema`
- 物理帧：`conversationTopicWireCandidateSchema`（complete/fragment 原样透传，不重编码）
- 订阅与双向 resync 携带的水位均复用 `conversationResyncParamsSchema` 的严格 `base`：非空 `logEpoch`、非负整数 `seq`，不接受额外键。首次订阅可省略，resync 显式传 `null` 表示不持有可恢复水位。

消息类型：

| 方向 | 类型 | 语义 |
| --- | --- | --- |
| Host → main | `session-resident/acquire` | 请求会话角色：无主/自己是 owner → `owner`；其他存活 Host 是 owner → 建立只读 lease |
| main → Host | `session-resident/acquire-result` | `mode: "owner"` 或 `mode: "readonly"`（含 leaseId、ownerHostId、subscribe ACK）或失败 |
| main → owner Host | `session-resident/owner-subscribe` | 让 owner Host 用内部可信连接订阅会话（含订阅选项与能力位） |
| owner Host → main | `session-resident/owner-subscribe-result` | 返回 v4 subscribe ACK 或错误 |
| Host → main | `session-resident/release` | 释放只读 lease（幂等） |
| main → owner Host | `session-resident/owner-unsubscribe` | 退订该 lease 的 base 订阅 |
| owner Host → main | `session-resident/owner-unsubscribe-result` | 退订结果 |
| Host → main | `session-resident/resync` | 只读订阅 same-sub recovery |
| main ↔ owner Host | `session-resident/owner-resync` / result | owner Host 对 base 订阅执行 `resyncConversationV4` |
| Host → main | `session-resident/read` | 只读查询（含可选 leaseId、白名单 method、原参数） |
| main ↔ owner Host | `session-resident/owner-read` / result | owner Host 用内部可信连接调用白名单只读方法 |
| owner Host → main | `session-resident/frame` | 原始 `ConversationTopicWireCandidate` + leaseId |
| main → subscriber Host | `session-resident/readonly-frame` | 同一帧原样转发给订阅 Host |
| owner Host → main | `session-resident/owner-unavailable` | owner 会话 stopping/faulted 或 owner Host 即将释放 |
| main → subscriber Host | `session-resident/readonly-unavailable` | 明确通知只读订阅不可用（附 reason） |
| owner Host → main | `session-resident/owner-release` | owner Host 本地首次订阅失败且无只读订阅者时撤销 owner 记录 |
| Host → main | `session-resident/takeover` | 显式请求接管写所有权（只读订阅者或新窗口，用户显式动作） |
| main → Host | `session-resident/takeover-result` | 接管成功（`mode: "owner"`、新 owner/旧 owner id）或结构化错误 |
| main → owner Host | `session-resident/owner-takeover-request` | 仅在 main 判定 owner 已 detach 后征询显式释放同意 |
| owner Host → main | `session-resident/owner-takeover-result` | owner 校验无活跃执行后同意并撤销本地写/转发，或拒绝 |

错误码：`sessionResidentReadonly`（只读订阅写请求被拒）、
`sessionResidentOwnerUnavailable`、`sessionResidentWorkspaceMismatch`、
`sessionResidentHostUnavailable`、`sessionResidentLeaseNotOwned`、
`sessionResidentTakeoverRejected`（owner 仍活跃/安全条件不满足）、
`sessionResidentTakeoverInProgress`、`sessionResidentAlreadyOwner`、
`sessionResidentOwnerBusy`（owner 仍有活跃执行）、
`sessionResidentOwnerRevoked`（旧 owner 写所有权已被接管撤销）。

### 3.1 空闲探测、释放与写租约信封（演进规格 §4.1，时序见 §13）

- Main → Host：`ProbeHostIdle` / `CancelHostIdleProbe` 只带非空 `requestId`；Host → Main：`HostIdleResult` 带相同 `requestId` 与布尔 `idle`。取消仅作用于对应探测，过期回执无效。Host → CLI：`workspace/checkIdle` 严格接收 `{}`，严格返回 `{ idle: boolean }`。以上均为服务内部协议，未知或无效回执不能授权回收。
- `acquire` 仅为写准入时带 `writeOnly: true`（不接受 `false`），已有其他 owner 时直接拒绝为只读，不建立只读订阅或唤醒 owner。缺省保留原订阅语义。
- `acquire-result` / `takeover-result` 的成功 `owner` 分支可携带 `writeLeaseId`；`owner-takeover-request` 指向待撤销的旧租约，`owner-unavailable` / `owner-release` 回传当前非空租约。仅为读取旧信封允许缺省，不能据缺省字段推断新租约；readonly 和失败分支拒绝该字段，旧租约上报不得清除新 owner。
- `session/releaseIdle` 入参复用严格的 `sessionLifecycleParamsSchema`，回执为严格的 `sessionReleaseIdleResultSchema`。这是针对已路由实例的原子请求，不是 `session-resident/release`（退订）、强停、删除或只读查询；不改变 v4 命令面。
- 仅 `released: true` 可用作该次释放确认。验收覆盖 `ready` 但仍忙时返回 `false`、排空后确认、旧 CLI 不识别方法、断线和回执缺字段或多字段；后三类均不得推定已空闲或回退强停。接管仍须校验当前 owner/lease，不得复用迟到确认。

### 3.2 只读订阅的可信端口与能力

```text
订阅 Host 的可信 attachment + clientHello → acquire.options → owner-subscribe.options
  → owner 按 lease 绑定 clientMode 与能力 → 同一内部连接的订阅、只读查询与恢复
```

- `options.clientMode` 复用 v4 订阅的 `desktop-continuous | web-remote-replayable`，仅为兼容旧信封允许省略。新订阅从可信端口读取，不能由 Renderer 自报或按 owner 的端口推断；重挂必须按新 lease 绑定，不沿用旧连接权限。
- 该订阅只透传已协商的 `workflowRunDeltas`、`pluginDiscoveryUi`、`historyFirst`，只认显式 `true`；缺席或 `false` 不启用。`workspaceHookReviewUi` 属于握手，不是会话订阅能力。`connectionId` 由 owner 按 lease 构造，不接受 options 自报。
- 验收：桌面与手机同时只读订阅同一会话，前者连续投递、后者可重放；手机的行分页与附件预览不得借用桌面模式。旧 options 缺省仍可解析；非法模式、类型错误和未定义的能力键拒收。

## 4. 事件顺序与状态转换

### 4.1 首窗口建立写 owner

```text
UI A (Host A renderer)
  → agentService.subscribeConversationV4 (经 Host A attachment connection scope)
  → Host A wrapper: sessionResident/acquire { sessionId, target }
  → main SessionResidentHub: 无记录 → 创建 record + writeOwner(ownerHostId=A) → acquire-result mode=owner
  → Host A wrapper: base(真实本地 agentService).subscribeConversationV4
  → 成功: noteLocalOwner(target, sessionId); 返回 ACK 给 UI A
  → 失败且此前未登记过 owner: sessionResident/owner-release（main 仅在无只读 lease 时删除记录）
```

### 4.2 第二窗口只读 attach

```text
UI B (Host B renderer)
  → agentService.subscribeConversationV4 (Host B attachment connection scope)
  → Host B wrapper: sessionResident/acquire { sessionId, target, options }
  → main: record 存在且 ownerHostId=A != B
       创建 ReadonlyLease(leaseId, state=pending-owner-subscribe)
       向 Host A 发送 session-resident/owner-subscribe { leaseId, options }
  → Host A bridge: base.subscribeConversationV4({
        workspace, sessionId, options,
        __zcodeTrustedV4Connection: { connectionId: "session-resident:<leaseId>", ...options能力位 }
      })
  → CLI(A) 返回 ACK { subscriptionId = S }
  → Host A: 登记 owner lease(S → leaseId) 并挂钩 workspace 帧/生命周期监听
           返回 owner-subscribe-result ACK
  → main: 记录 lease.ownerSubscriptionId=S, state=active
          返回 acquire-result(mode=readonly, leaseId, result=ACK) 给 Host B
  → Host B bridge: 保存 S → leaseId / session 映射；wrapper 返回 ACK 给 UI B
```

后续帧（复用同一物理帧，不转换）：

```text
CLI(A) v4/conversation/frame (subscriptionId=S)
  → base agentService(A) workspace emitter
  → Host A bridge 按 S 匹配 ownerLease（其他订阅帧全部忽略）
  → session-resident/frame { leaseId, frame }
  → main: 校验 lease 属于 source owner、state=active、frame.subscriptionId===S
  → session-resident/readonly-frame { leaseId, frame }
  → Host B bridge: 按 leaseId 找到 target/workspace，发给本地 workspace emitter
  → Host B connection scope → UI ConversationProjectionStore 正常组装/应用
```

只读查询（`rowsRange` / `plans` / `workflow*` / 文件摘要/撤销预览 / 附件读取 /
`queryConversationCommandsV4` / `getSessionLifecycle` 等白名单）：

```text
UI B → Host B wrapper 检测到 session 处于 readonly lease（getSessionLifecycle 额外允许
       无 lease 探测）→ session-resident/read { leaseId?, sessionId, target, method, params }
→ main 按 lease 或注册表 owner 路由（owner=自己/无 owner 时回 route=local）
→ owner Host 用内部可信连接调用同一 v4 只读方法（原参数、原返回类型）
→ result 原路回传；Host B 仅在 route=remote 时采用，route=local 时回落本地 base
```

### 4.3 退订与重订阅

```text
UI B unsubscribe → Host B wrapper → session-resident/release { leaseId }
  → main 立刻摘除只读 lease（迟到帧丢弃）→ owner-unsubscribe → Host A base.unsubscribeConversationV4
  → 结果回到 Host B → Host B wrapper 完成退订
```

- `release` 幂等：lease 不存在返回成功（`alreadyReleased`）。
- resync 走 `session-resident/resync` → owner Host 对同一 base subscriptionId 调
  `resyncConversationV4`；ACK/快照帧继续经同一 frame 路由返回。
- 订阅断开可恢复：UI 重新 subscribe 时 Host B 重新 `acquire`；若 owner 仍存活则得到新 lease，
  owner Host 用新 connectionId 重新订阅，不依赖旧 lease。

### 4.4 owner 关闭 / 离线

触发：

- main `spawnHostProcess` 的 `child.on("exit")` → `SessionResidentHub.unregisterHost(windowId)`
- owner Host 收到自身 base `onDynamicSessionLifecycle` 的 `stopping` / `faulted`
- owner Host 资源释放（`disposeHostResources`）时 bridge 上报 `owner-unavailable`

处理：

```text
owner 不可用
  → main 遍历该会话所有只读 lease：发送 readonly-unavailable { leaseId, sessionId, reason }
  → 删除 lease + 删除 SessionResidentRecord（不把 writeOwner 转给任何只读订阅者）
  → 待处理的 acquire/read/resync/release 全部以明确错误/成功收口，不悬挂
Host B 收到 readonly-unavailable
  → lease 标记 unavailable；停止接受该 lease 的后续帧
  → 向 workspace lifecycle emitter 发出一次性 SessionLifecycleSnapshot:
      state="faulted", revision 递增,
      lastError={ operation:"ensureReady", code:"sessionResidentOwnerUnavailable", message }
  → UI store 按既有逻辑进入 error（保留最后一次真实投影，不补造任何帧/快照）
  → readonly session 映射保留到该订阅显式释放后清理，期间该会话写请求仍被拒绝
```

不自动夺取写所有权：main 不向订阅者发送 owner 角色；Host B 也不会因为 owner 消失而自动
`acquire` 或把已有订阅改为写订阅。用户关闭并重新打开会话（显式重新 subscribe）后才会重新
`acquire`，届时若会话已被释放，可按现有 first-wins 成为新 owner；该重开是用户动作，不是自动恢复。

### 4.5 本地执行宿主与端口回收（演进规格 §4.1）

```text
Server Core 共用的服务装配 → 本机 owner Host 持有唯一 Agent / Worker 与 resident bridge
  ├─ owner 转发白名单、空闲探测和接管释放 → 原始 Agent（私有，不经 RPC，不再次 acquire）
  └─ 桌面 / 手机端口或 Host 内部任务 → 按调用来源选受保护 Agent → 同一 bridge → CLI
最后端口 detach → 撤销该连接权限并清订阅 → Main 探测(requestId) → Host 封写、核对在途与 CLI
  ├─ 未知、忙或已取消 → idle=false；仅本代探测可解封
  └─ 确认排空 → idle=true，保持封写至 Dispose、同代 CancelHostIdleProbe 或新 AttachServicePort
```

- 首次端口和后续端口均可独立丢弃。端口关闭不能释放服务集合或把旧请求改成内部任务。Task、Session、worktree、Bot、自动化和扩展经装配时注入的同一保护边界；来自 RPC 的异步转调保留该连接的权限，不从其他端口借用，也不接受参数自报权限。远端仍由 Source Server 处理，不能套用本机 owner。
- 验收包括：启动期间关窗再重挂、两个端口并发转调同一任务且其中一个只读、无窗口时 cron/审批/收尾仍阻止回收、旧探测应答晚于取消及重挂、CLI 探测失败不回收、仅显式退出或确认空闲后清理宿主。Main 另行核对跨 Host lease，Host 不保存第二份路由或队列。

## 5. 只读边界（不发送输入、不审批、不写设置）

Host B 的 agent service 包装器（`sessionResidentAgentService.ts`）对本地桌面、手机 attachment
及同一执行宿主的内部调用生效，并对已处于只读 lease 的会话：

- `sendConversationCommandV4`：校验 `envelope.sessionId`（createSession 同时校验
  `payload.sessionId`）；命中只读会话立即以 `fault.sessionResident.readonly` 拒绝，不进入本地 CLI。
  审批（`resolveInteraction`）、设置/模式切换（`switchModelConfig`/`switchMode` 等）都是命令，
  一并被拒。
- 写方法：`attachmentBegin/Chunk/Commit/AbortV4`、`sendPrompt`、`compactSession`、`goalSession`、
  `closeSession`、`setModel`、`setThoughtLevel`、`setMode`、`ensureSessionReady`、
  `stopSessionRuntime`、`restartSessionRuntime` 命中只读会话时拒绝。
- 只读 lease 协议面只暴露白名单只读方法与原始 v4 订阅帧；不暴露设置服务、终端、文件写入、
  attachment 上传或 owner Host 的 ServiceCollection / MessagePort。
- 第二窗口的本地 settings 属于本窗口自身，不经本协议写入 owner Host。
- `setConnectionFlowStateV4`：当该 attachment 只有只读订阅、没有本地 owner 订阅时直接 no-op，
  避免为了背压状态唤起 Host B 的本地 CLI；存在本地订阅时仍走本地原逻辑。只读订阅的流控
  透传到 owner Host 列入未完成项。

事件合并：包装器把 base 的 `onDynamicConversationFrame` / `onDynamicSessionLifecycle` 与
bridge 的只读帧/不可用生命周期事件合并返回；因此 UI 的 `ConversationTransport` /
`SessionDataLayer` / `ConversationProjectionStore` 无需新投影类型或第二套传输实现。

## 6. 协议与生命周期不变量

1. **first-wins**：main 单线程处理 acquire；同一 sessionId 第一个 acquire 成为 owner；后续来自
   其他 Host 的 acquire 只能是只读。
2. **workspace 校验**：同一 sessionId 的 acquire/read 如果带来的 workspace key 与 record 不一致，
   失败关闭（`sessionResidentWorkspaceMismatch`），不按裸 sessionId 猜测。
3. **帧校验**：owner Host 只转发 `frame.subscriptionId === lease.ownerSubscriptionId` 的帧；
   main 再校验 source host / lease 归属 / state；Host B 按 leaseId 匹配后转发。迟到或已释放 lease
   的帧直接丢弃，不缓存、不重放。
4. **owner 失败不阻断 owner 会话**：只读订阅只增加 owner Host 的独立 base 订阅；订阅/转发失败
   只拒绝对应 lease，不影响 owner Host 自己的 CLI 订阅与其他 lease。
5. **清理**：Host 退出/窗口关闭/Dispose 时 main 清理其 owner 记录与订阅者 lease，并对端 Host
   发 owner-unsubscribe；bridge dispose 拒绝所有 pending 请求并释放 emitter。
6. **无超时兜底**：请求关联全部由 host/subscriber 生命周期事件收口，不靠 timeout 定时器猜测完成。
7. **不持久化**：注册表仅进程内内存；进程退出即清空，CLI/DB 仍是会话事实唯一持久源。

## 7. 最小切片落点

| 文件 | 职责 |
| --- | --- |
| `packages/shared/src/session-resident/index.ts` | 新消息 schema、错误码、只读方法白名单；复用 v4 ACK/帧 schema |
| `packages/shared/package.json` | 新增 `./session-resident` 公开子路径导出 |
| `packages/desktop/src/main/sessionResidentHub.ts` | 唯一注册表 + lease/订阅/查询路由 + 装配入口 |
| `packages/desktop/src/main/sessionResidentHubTypes.ts` | 注册表/lease/pending 请求类型集中定义 |
| `packages/desktop/src/main/sessionResidentHubCleanup.ts` | Host 退出/pending 请求收口（不转移写所有权） |
| `packages/desktop/src/main/desktopHostProcess.ts` | 注册/注销 Host 到 hub；保持既有 BroadcastHub 不动 |
| `packages/desktop/src/main/index.ts` | 创建 `SessionResidentHub` 并注入 spawn 依赖 |
| `packages/desktop/src/host/session-resident/bridge.ts` | Host 侧桥：只读 acquire-release-resync-read / 帧与不可用事件 / 订阅映射 |
| `packages/desktop/src/host/session-resident/owner-bridge.ts` | owner 角色：内部可信 base 订阅、帧过滤转发、owner 只读查询、不可用上报 |
| `packages/desktop/src/host/session-resident/utils.ts` | Host 侧共享纯函数/错误构造/可信 carrier 工具 |
| `packages/desktop/src/host/sessionResidentAgentService.ts` | 本地桌面 attachment 的 agentService 包装：拦截 v4 读写、合并事件 |
| `packages/desktop/src/host/index.ts` | 创建 bridge、parentPort 早分流入站消息、为本地桌面 attachment 包装 agentService、Host 资源释放时 dispose bridge |
| `packages/desktop/test/sessionResidentAttach.test.ts` | 定向回归：协议校验、first-wins、只读帧转发、写拒绝、查询转发、owner 退出清理、越权 lease 拒绝 |

UI v4（`packages/ui/src/v4/**`）本切片**无需新增投影/事件类型**：第二窗口仍使用既有
`createAgentConversationTransport` + `SessionDataLayer`，只读语义由 Host 侧包装器和 main 注册表保证。

## 8. 验收场景（定向回归）

1. 首窗口 acquire → owner；帧正常本地订阅。
2. 第二窗口 acquire → readonly；owner Host 收到 owner-subscribe 并建立独立 connectionId 订阅；
   owner 帧经 main 转发到第二窗口，帧内容与原始 `ConversationTopicWireCandidate` 深度相等。
3. 第二窗口发送 `sendConversationCommandV4` / 写方法 / attachment 上传 → `fault.sessionResident.readonly`；
   不调用 owner/本地 base 写方法。
4. 第二窗口退订 → owner-unsubscribe 发出、lease 清理、后续帧丢弃；重复 release 幂等成功。
5. owner Host 退出 → 只读订阅者收到 `readonly-unavailable`，Host B 发出 revision 递增的
   `faulted` lifecycle 快照（不伪造帧），request pending 全部收口，且第二窗口不自动成为 owner。
6. 只读 `read` 查询经 main 路由到 owner Host 并返回原结果；`getSessionLifecycle` 可探测 owner 归属。
7. 来自错误 Host 的 lease release/frame/read 被拒绝。
8. Host B 自身退出 → main 清理其只读 lease 并通知 owner Host 退订。

## 9. 明确未完成项（本切片不假装完成）

- **完整常驻 daemon**：Host/CLI 仍随窗口生命周期；owner 窗口关闭且**没有**只读订阅者时
  会话随 owner Host 退出，不提供无条件脱离窗口的常驻 server（窗口关闭保留仅覆盖仍有只读
  lease 的 owner Host，见 §10）。
- **断线自动恢复**：owner 短暂不可用后不自动重连/重放；订阅者停留在不可用错误，需显式重开。
- **跨窗口写接管 / lease 转移**：由 §12 的显式 `session-resident/takeover` 承接；只在 owner Host
  已不可用、已 detach（窗口关闭/保留）且 owner 同意无活跃执行，或 recoverable/无 live owner 时
  原子转移；不自动把只读订阅者升级为写。
- **完整读面覆盖**：只读白名单覆盖会话展示所需的主要只读查询；`onDynamicContextCompositionChanged`
  等 live 通知（非投影帧）不在转发范围。
- **只读订阅的流控/背压透传**：不向 owner Host 转发 saturation/closed 流控。
- **跨窗口设置/审批/终端/附件上传**：仍完全留在 owner 窗口；第二窗口只读视图不能代写。
- **远程 workspace 会话**：本切片只处理本地 window-scoped Host 的本地会话；远程/手机
  replayable attachment 不接入该注册表。
- **持久化/多窗口恢复（§11 已补最小切片）**：归属元数据落盘并在应用重启后加载为可恢复条目，
  新窗口显式 acquire 时按 first-wins 接管；仍不是完整 daemon，不自动重开/不恢复运行中任务，见 §11.5。
- **架构策略登记**：新目录 `packages/shared/src/session-resident` 落在未受管 `shared` 模块下，
  需由 `architecture:adopt` 或 policy 条目登记（本次按要求不改 `architecture-policy.yaml`）。

## 10. 后续切片：owner 窗口关闭/重开与显式重新 attach

本切片在既有最小切片上补齐 **owner 窗口关闭后的生命周期边界、显式新窗口 re-attach、
owner windowId 更新与 pending 请求收口**，不扩大成完整 daemon。

### 10.1 唯一所有者与边界

- `SessionResidentHub` 仍是唯一权威所有者；保留 Host 不产生第二份 record、lease 或会话投影，
  Host 侧 bridge 仍只是传输适配器。
- main 是窗口关闭/保留/回收的唯一决策者：
  - **不保留**：应用退出、强制退出、数据目录迁移中，或 owner Host 没有任何带只读 lease 的
    owner 会话 → 按既有路径 `disposeHostProcess`；Host exit 后 `cleanupSessionResidentHostGone`
    发送 `readonly-unavailable` 并删除 record（不转移写 owner）。
  - **保留**：非应用退出且 owner Host 仍拥有至少一个 `readonlyLeaseIds.size > 0` 的会话 →
    `detachHostWindowIfRetained(windowId)` 摘除窗口映射，Host 进程继续存活；record/lease 的
    `ownerHostId` 不变，仅标记 `ownerWindowDetached=true`。保留期间只读帧与只读查询继续路由到
    同一 `ownerHostId`，不复制/伪造任何会话状态。
- 保留 Host 只是“仍有只读消费者的 owner Host 暂不被窗口销毁”，不是无主常驻：
  最后一个只读 lease 消失（显式 release / owner unavailable / owner release / 订阅者 Host 退出）时，
  `onRetainedHostIdle(hostId)` 回调 main 回收该 Host；不靠 timeout 猜测。
- 显式新窗口 re-attach：新窗口 `dom-ready` 时 main 通过既有 `AttachServicePort` 复用保留的
  owner Host，并把 hub 中的 Host→window 绑定、owner 记录 `ownerWindowId` 与只读 lease 路由元数据
  更新到新窗口；不 spawn 第二个 Host/CLI，不把会话状态从旧 Host 复制到新 Host。
- 保留 Host 被回收失败或新窗口绑定冲突时 fail closed：回收该 Host，新窗口回落正常 spawn 新 Host。

### 10.2 状态与事件顺序

```text
[owner 窗口关闭]
win "closed"
  → main retainOwnerHostForWindowClose(child, windowId, label)
    ├─ forceQuit / 应用退出 / 迁移中 → false → disposeHostProcess → Host exit
    │    → hub cleanup：readonly-unavailable + 删除 record/lease + pending 全部收口
    └─ hub.detachHostWindowIfRetained(windowId)
         ├─ 无只读 lease → null → 走上面退出路径
         └─ 有只读 lease → { hostId, sessionIds }
              ├─ hostIdByWindowId 删除；host.windowId=0、detached=true
              ├─ record.ownerWindowDetached=true；lease.ownerWindowDetached=true
              ├─ 该 Host 作为订阅者的 lease 全部释放，并收口其订阅者侧 pending
              └─ main 记录 retainedOwnerHosts(hostId → child/label/startupPayload)；
                 Host 不 dispose，只读帧/查询继续按原 ownerHostId 路由

[保留 Host 的显式新窗口 re-attach]
新窗口 dom-ready（未 spawn 新 Host 前）
  → main tryAdoptRetainedHostForWindow(win, newWindowId, label)
     → hub.rebindHostWindow(hostId, newWindowId)
          host.windowId=newWindowId、detached=false、hostIdByWindowId 更新
          owner record.ownerWindowId=newWindowId、ownerWindowDetached=false
          lease.ownerWindowId/ownerHostId 路由保持同一 ownerHostId；订阅者窗口若为该 Host 则更新
          pending 请求以 hostId 为键继续有效，不重挂、不丢弃
     → adoptHostProcessWindow(child, win)：切换数据库启动 relay / 导航绑定 / 消息归属窗口
     → child.postMessage(AttachServicePort) + new renderer postMessage(ServicePort)
     → windowHostProcessMap 新 windowId → 同一 child；taskRealtime 重新绑定同一 hostId
     → 不复制会话状态、不发送第二次 owner acquire

[保留 Host 空闲回收]
最后一个只读 lease 被 release / owner unavailable / owner release / 订阅者 Host 退出
  → maybeNotifyRetainedHostIdle(hostId)（detached 且无带 lease 的 owner 会话）
  → onRetainedHostIdle(hostId) → main disposeHostProcess → Host exit → cleanup（无 lease 时静默删 record）

[owner Host 已退出后的显式重开]
owner 窗口关闭（无只读 lease）→ Host exit → subscriber 收到 readonly-unavailable + faulted
  → 不自动 acquire / 不自动升级写
用户显式重新 subscribe（Host B wrapper → bridge.acquire）
  → main 无 record → first-wins 授予 Host B owner
  → Host B bridge 清掉该 session 残留 readonly lease 映射/unavailable 缓存
  → 本地 base.subscribeConversationV4 成功；后续写/读/lifecycle 走本地 owner 路径
  → 不补造旧帧/快照；若本地订阅失败仍按既有 OwnerRelease 撤销 owner record
```

### 10.3 pending 请求收口

- owner 窗口关闭但 Host 保留：
  - 被关闭窗口作为**订阅者**留下的 pending acquire/resync/read/release 明确收口：
    acquire/read/resync 回对应错误（`sessionResidentHostUnavailable` / `ownerUnavailable`），
    release 回成功；对应 pending owner-subscribe 取消并清理 lease。
  - 其他存活订阅者发往保留 owner Host 的 pending 请求继续按 `hostId` 有效；Host 退出时由
    `cleanupSessionResidentHostGone` 统一失败/完成，不悬挂。
- owner 上报 `owner-unavailable`：
  - 该 session 的 pending acquire（pending-owner-subscribe）回 `ownerUnavailable`；
  - 受影响 lease 的 pending resync 回 `ownerUnavailable`；pending read 按 sessionId 回错误；
  - 该 session 已发起的 pending release 回成功（lease 已摘除）；随后发送 `readonly-unavailable`。
- 显式 release：该 lease 的 pending resync/release 立即收口，不等待 owner 回包。
- 重绑 windowId 不改变 hostId：listener 只注册一次（message/exit 绑定按 hostId），
  Host exit 按 hostId 注销（修复捕获旧 windowId 在重绑后漏清理 owner/lease 的 bug）；
  重绑/回收不创建新 timer。

### 10.4 文件与验收（本切片）

| 文件 | 本切片职责 |
| --- | --- |
| `packages/desktop/src/main/sessionResidentHubTypes.ts` | `detached`/`ownerWindowDetached`/lease ownerWindowId/保留回收 option 类型 |
| `packages/desktop/src/main/sessionResidentHub.ts` | `detachHostWindowIfRetained`、`rebindHostWindow`、按 hostId 注销、pending 收口与 idle 回调 |
| `packages/desktop/src/main/desktopHostProcess.ts` | `adoptHostProcessWindow` 切换保留 Host 的窗口绑定（启动 relay/导航/消息归属） |
| `packages/desktop/src/main/desktopWindowLifecycle.ts` | 窗口关闭保留决策回调、新窗口 `dom-ready` 显式 re-attach 回调 |
| `packages/desktop/src/main/index.ts` | retainedOwnerHosts 登记/回收、应用退出纳入清理、显式 adopt 与 hub rebind |
| `packages/desktop/src/host/session-resident/bridge.ts` | 显式 re-acquire 为 owner 时清理旧 readonly 映射与 unavailable 缓存 |
| `packages/desktop/test/sessionResidentAttach.test.ts` | 定向回归：显式重开、保留/重绑/无状态复制、无 lease 不保留、idle 回收、pending 收口 |

验收场景（已加入定向测试，10/10 通过）：

1. owner 退出后不自动转移写；显式重新 subscribe 后 Host B 获得 owner，写/读/lifecycle 走本地，
   旧 readonly 映射与 unavailable 缓存被清理。
2. owner 窗口关闭且存在只读 lease：`detachHostWindowIfRetained` 保留 Host，帧继续路由；
   `rebindHostWindow` 更新 `ownerWindowId`/lease 路由，record 数不增加；重绑后 Host exit 正常注销。
3. 无只读 lease 不保留；最后一个只读 lease 释放触发 `onRetainedHostIdle`。
4. owner unavailable 时 pending acquire/read/resync/release 全部明确收口并下发 unavailable。

### 10.5 本切片未完成项

- **完整 daemon 化**：保留 Host 仅在有只读 lease 时存活；没有后台无消费者常驻、窗口全部关闭后的
  后台 Session Server。应用重启恢复仅覆盖 §11 的注册表元数据持久化 + 显式 acquire 懒接管。
- **保留 Host 的完整窗口级服务重绑**：仅重绑数据库启动 relay、导航与 agent attachment；
  浏览器/插件沙箱/终端/设置等窗口级能力在旧窗口销毁后不承诺跨窗口接管（业务会话读取仍可用）。
- **远程 workspace 会话**：保留/重绑只覆盖本地 owner 会话；窗口关闭仍按既有逻辑释放该窗口
  的远程 workspace 会话。
- **跨窗口写接管**：由 §12 的显式 `session-resident/takeover` 承接（detached owner 显式同意或
  无 live owner 时原子转移 writeOwner）；仍不把写能力自动转给只读订阅者，新窗口在 owner 正常
  活跃时只能走显式 attach 回同一 owner Host 或只读 lease。
- **自动重连/重放与完整流控**：订阅不可用仍需用户显式重开；只读流控/背压透传仍未实现。

## 11. 应用重启会话恢复与持久化注册表（最小切片）

本切片补齐「完整 daemon / 应用重启会话恢复」的最小正确切片：**归属元数据落盘 + 启动加载为
可恢复条目 + 新窗口显式 acquire 时 first-wins 懒接管**。它不是独立常驻 daemon，见 §11.5。

### 11.1 边界与不变量

- 只持久化**归属元数据**：`sessionId`、`workspacePath`、`workspaceIdentity?`、`ownerHostId`、
  `ownerWindowId`、`writeLeaseId`、`acquiredAt`。绝不持久化消息投影、rows/deltas、任务事实、
  只读 lease 或第二份会话状态；会话事实唯一持久源仍是 CLI/session-store。
- 应用启动时 `SessionResidentHub` 加载注册表，把上次进程的 owner 记录标记为
  `recoverable=true`（无 live owner Host，`readonlyLeaseIds` 为空）；不伪造旧投影、旧帧、
  旧订阅或旧 lease。
- 同一 `sessionId` 的**显式 acquire** 遇到 `recoverable` 记录时，可按 first-wins 接管为新 owner；
  不因旧 `ownerHostId` 不在 `hostsById` 直接拒绝。接管后 Host 照常调用本地
  `subscribeConversationV4`，经既有 Host/CLI/session-store 路径重新打开会话；订阅失败仍走
  `owner-release` 撤销记录。
- 只读订阅者不自动升级为写 owner：可恢复期间无 lease 的 `read` 只回落 `route=local` 让 Host 用
  本地 CLI 探测，不改变归属；只有显式 `acquire`（用户重新订阅/打开）才接管。已有 live owner
  时的只读 lease、帧校验、unavailable 语义保持不变。
- 应用正常退出前先冻结快照；之后 Host 退出清理只清内存，不删除盘上可恢复条目。
- 注册表路径由 main 注入：`join(app.getPath("userData"), "session-resident-registry.json")`；
  测试/装配可通过 `SessionResidentHubOptions.registryRootDir`、`registryFilePath` 或
  `registryStore` 注入根目录/路径/store。

### 11.2 文件格式与原子写入

```json
{
  "version": 1,
  "updatedAt": 1780000000000,
  "checksum": "<sha256 hex>",
  "entries": [
    {
      "sessionId": "session-1",
      "workspacePath": "/workspace/demo",
      "workspaceIdentity": "/workspace/demo",
      "ownerHostId": "host-uuid",
      "ownerWindowId": 101,
      "writeLeaseId": "write-1",
      "acquiredAt": 1780000000000
    }
  ]
}
```

- `checksum = sha256(JSON.stringify({ version, entries }))`，`entries` 先按 `sessionId` 排序；
  `updatedAt` 不参与校验。`entries` 严格 schema 校验，未知字段直接拒绝。
- 写入：`mkdir` → 写 `<file>.<pid>.<uuid>.tmp` → `renameSync` 原子替换；写失败只记 warn，
  不影响主流程。
- 读取：文件不存在（ENOENT）返回空；JSON 非法、schema 不符、版本不符、checksum 不匹配均记 warn
  并返回空注册表（fail-safe，不崩溃）；同 `sessionId` 重复条目按排序后首条去重。
- 注册表大致仅包含正在存活/上次正常退出时的 owner 归属，不限制条数但上限 10,000 条。

### 11.3 启动恢复顺序与生命周期

```text
[应用启动]
main 构造 SessionResidentHub(registryRootDir=userData)
  → store.load() 校验 version/checksum
  → 每条记录写入内存 sessions：recoverable=true、无 live host、readonlyLeaseIds 空
  → 不重放任何帧/快照/lease

[新窗口 Host 显式 acquire]
acquire(sessionId, workspaceKey)
  ├─ record 不存在 → 常规 first-wins 成为 owner → 落盘
  ├─ record.recoverable（无 live owner）
  │    → workspaceKey 不一致：workspaceMismatch 失败关闭，条目保持 recoverable
  │    → 一致：first-wins 接管 owner，ownerHostId/ownerWindowId 更新、新 writeOwner leaseId
  │            → 落盘条目（recoverable=false 仅内存字段，新 owner 元数据写盘）
  │            → 回 acquire-result mode=owner
  │            → Host 调本地 base.subscribeConversationV4：
  │                 ├─ 成功：noteLocalOwner；后续帧/查询走本地 owner 路径
  │                 └─ 失败（会话缺失等）：host 发 owner-release → hub 删除记录 + 删盘上条目
  └─ record 为 live owner 且非本 Host → 只读 lease（保持既有语义；不升级写）

[可恢复期间只读探测 read 无 lease]
record.recoverable → hub 回 route=local（不转发给已退出的旧 ownerHostId，不伪造结果）
  → Host 回落本地 base 走 CLI/session-store（如 getSessionLifecycle）；不改变归属

[应用正常退出 / relaunch / clear-all-data]
prepareAppQuit 起点：
  ├─ 普通退出：hub.freezeRegistryForShutdown() → 当前 owner 元数据快照强制落盘并冻结
  │    → 之后 Host 退出 cleanup 只清内存，盘上条目保留到下次启动
  └─ clear-all-data：hub.clearPersistedRegistryForDataClear() → 清空盘上注册表并冻结
       （后续 hints 不再写回），避免已清除会话重启后复活
```

生命周期与落盘规则：

| 事件 | 内存注册表 | 磁盘注册表 |
| --- | --- | --- |
| owner 建立 / recoverable 接管 | 新建或覆盖 record（live） | upsert 条目 |
| `rebindHostWindow` | 更新 Host→window 与 owner/lease 路由元数据 | upsert（ownerWindowId 更新） |
| owner 窗口关闭且 Host 保留（仍有只读 lease） | record 保留，`ownerWindowDetached=true`，ownerHostId 不变 | 保留（owner 仍 live） |
| owner 窗口关闭且无只读 lease / Host 退出 | cleanup 删除 owner record 并通知只读订阅者 | 删除条目（正常退出冻结期间除外） |
| owner 上报 unavailable（stopping/faulted） | 删除 record + lease，不转移写 owner | 删除条目 |
| `owner-release`（本地首次订阅失败） | 无 lease 时删除 record | 删除条目 |
| 显式 `deleteSession` 命令成功 | Host 发 `owner-unavailable(reason=session-deleted)` → 删除 record | 删除条目 |
| 显式 `closeSession` 成功关闭 | Host 发 `owner-unavailable(reason=session-closed)` → 删除 record | 删除条目 |
| 应用正常退出 / relaunch | 冻结后 Host 退出只清内存 | 保留快照条目供下次启动恢复 |
| 应用崩溃 / 被强制结束 | 进程内存丢失 | 保留最后一次变更落盘的条目，下次加载为 recoverable |
| 恢复条目的会话已不存在 | 显式 acquire 后本地 subscribe 失败 → owner-release 删除 | 删除条目，不复活 |

Fail-safe 与防复活说明：

- 缺会话（CLI/session-store 已无该 session）：启动时不读会话库、不崩溃；条目只在用户显式打开时
  经 Host 本地 subscribe 校验，失败即清理，不伪造任何历史帧或任务事实。
- 损坏注册表（非法 JSON / 未知字段 / 版本不符 / checksum 不匹配）：整文件丢弃并记 warn，
  以空注册表继续启动。
- 已删除会话：`deleteSession` / `closeSession` 成功立即删条目；clear-all-data 直接清空注册表；
  即使崩溃前残留条目，也只会停在 recoverable，不会凭元数据重建会话或写归属。

### 11.4 文件与验收

| 文件 | 本切片职责 |
| --- | --- |
| `packages/desktop/src/main/sessionResidentRegistryStore.ts` | 注册表文件 schema、version/checksum、原子写、损坏 fail-safe 读取 |
| `packages/desktop/src/main/sessionResidentHubTypes.ts` | `recoverable` 字段、registry 注入 option 类型 |
| `packages/desktop/src/main/sessionResidentHub.ts` | 启动加载可恢复条目、recoverable acquire 接管、read 回落 local、生命周期落盘、退出冻结与 clear-all-data |
| `packages/desktop/src/main/index.ts` | main 注入 userData 注册表根目录；`prepareAppQuit` 冻结快照；clear-all-data 清空注册表 |
| `packages/desktop/src/host/session-resident/owner-bridge.ts` | 显式关闭/删除上报 `owner-unavailable`，清理本地 owner 映射 |
| `packages/desktop/src/host/session-resident/bridge.ts` | 暴露 `reportOwnerUnavailable` 传输方法 |
| `packages/desktop/src/host/sessionResidentAgentService.ts` | `deleteSession` 成功与 `closeSession` 关闭后上报清理 |
| `packages/desktop/test/sessionResidentPersistence.test.ts` | 持久化格式/校验、重启恢复 first-wins、损坏/缺会话 fail-safe、删除/关闭清理 |

验收场景（定向测试 `sessionResidentPersistence.test.ts` 3/3 通过，旧 attach 回归 10/10 通过）：

1. 首窗口 acquire 落盘仅含归属元数据；冻结后 Host 退出不删盘；新进程加载为 recoverable；
   只读探测回落 local 不升级 owner；显式 subscribe 由新 Host first-wins 接管并清理旧状态；
   后续 Host 仍只能只读。
2. 可恢复条目 workspace 不一致失败关闭且条目保留；非法 JSON / checksum 不匹配 / 版本不符均返回
   空注册表且不崩溃。
3. `deleteSession` 与 `closeSession` 成功清理内存与磁盘条目；将会话删除后模拟缺失会话订阅失败，
   `owner-release` 清理恢复条目，新进程加载为空。

### 11.5 本切片未完成项

- **独立常驻 OS 进程 / 系统服务**：不启动脱离 Electron main 的 daemon；会话仍随窗口 Host/CLI
  存活，应用退出后没有后台进程继续运行会话或任务。
- **启动自动恢复 / 自动后台重开**：重启后只把归属元数据转为 recoverable；不自动恢复运行中的
  turn、队列、流式帧、订阅或自动为所有条目拉起 Host/CLI；必须由用户/UI 显式打开会话触发 acquire。
- **断线自动重连 / 重放**：与 §9 一致，不自动重连或重放，恢复后订阅从新 base 订阅开始。
- **只读 lease 跨重启**：只持久化 owner 归属元数据，不持久化只读订阅者 lease；重启后只读端需
  重新 acquire。
- **启动时存在性校验**：main 不直接读 CLI session-store；启动加载不做存在性预检，只在显式
  acquire 后由本地订阅失败清理。
- **跨应用实例 / 远程 workspace**：注册表只服务本机 desktop main 的本地会话；多实例并发写同一
  userData、远程 workspace、手机 replayable attachment 不接入。注册表随 `userData` 存放，不随
  `dataBaseDir` 迁移自动搬迁（clear-all-data 会清空）。
- **完整 daemon 化的其余能力**：保留 Host 后台无消费者常驻、只读流控透传等仍未实现
  （见 §9/§10.5）；跨窗口写接管见 §12。

## 12. 跨窗口写接管（显式 `session-resident/takeover`）

本切片在既有注册表/只读 attach/保留 Host/持久化恢复上补齐**显式跨窗口写接管**：
只读窗口或新窗口通过显式协议请求接管写所有权，main 在满足安全条件时原子转移
`writeOwner`；默认不自动升级、不在 owner 正常活跃时抢走写权限，不复制任何会话状态/投影。

### 12.1 安全条件与边界

`session-resident/takeover` 只由 Host 侧 bridge 发起（用户显式动作），main 单线程按以下顺序判定：

1. requester Host 已注册；`sessionId` 有注册表记录（否则 `sessionResidentSessionNotFound`）；
   workspace key 与记录一致（否则 `sessionResidentWorkspaceMismatch`）；同一会话已有接管握手
   进行中则 `sessionResidentTakeoverInProgress`；requester 已是当前 owner 且非 recoverable 则
   `sessionResidentAlreadyOwner`。
2. **无 live owner**：`record.recoverable`（应用重启可恢复条目）或记录指向的 `ownerHostId`
   不在 `hostsById`（owner Host 已不可用）→ 允许直接接管，无需握手。
3. **live owner 已 detach**：`host.detached` 或 `record.ownerWindowDetached`（owner 窗口关闭且
   Host 因只读订阅被保留，见 §10）→ main 向 owner Host 发 `owner-takeover-request`，由 owner
   Host 显式校验并同意（见 12.2），收到 `owner-takeover-result ok` 后才转移。
4. **live owner 正常活跃**（非 detach）：直接以 `sessionResidentTakeoverRejected` 拒绝，
   **不向 owner 发握手、不撤销旧 owner、不把只读升级为写**。
5. **owner 忙/无法确认**：owner Host 收到握手后检查 `getSessionLifecycle`，`state` 为
   `starting`/`stopping` 或查询失败时拒绝（`sessionResidentOwnerBusy`）；失败保持原 owner
   与全部 lease/pending 不变。
6. 接管边界与既有 first-wins acquire 不冲突：握手期间新的 acquire 被
   `sessionResidentTakeoverInProgress` 拒绝；recoverable 显式 acquire 仍按 §11 first-wins 接管；
   owner Host 退出后记录仍按 §10 cleanup 删除，显式 takeover 返回 `sessionResidentSessionNotFound`
   或在握手期间明确失败 `sessionResidentOwnerUnavailable`。

> 活跃执行判定的已知边界：`IZCodeAgentService` 没有暴露 per-session 活跃 turn 查询，owner Host
> 以 `getSessionLifecycle` 的 `starting`/`stopping` 以及 owner 窗口已 detach（main 验证）作为
> 可释放条件；完整 turn 级 busy 查询与 owner 主动提前释放写能力的独立 UI 入口不在本切片。

### 12.2 状态与事件顺序

```text
[detached owner 显式同意接管]
Host B bridge: session-resident/takeover { requestId, sessionId, workspace }
  → main：校验 workspace、无 pending、requester != owner
          ownerHost 存活但 detached → pendingTakeovers[ownerRequestId]
  → owner Host A: session-resident/owner-takeover-request { reason:"owner-window-detached" }
       ownerBridge: getSessionLifecycle
         ├─ starting/stopping/查询失败 → owner-takeover-result { ok:false, code:ownerBusy }
         │    → main 回 takeover-result error；原 record/writeOwner/lease/pending 全部不变
         └─ 无活跃执行 → revokeOwnerSession:
               旧 owner 标记 revoked（写命令/写方法拒绝）、清 localOwnerSessions/
               ownerLeases/binding.ownerSessions、退订只读 base 订阅、停止转发帧
            → owner-takeover-result { ok:true }
  → main handleOwnerTakeoverResult:
       1) 清理该会话所有只读 lease：
          - requester 自己的旧 lease 静默摘除；
          - 其他订阅者 lease 摘除并收到 readonly-unavailable(reason="owner-takeover")；
       2) 收口全部 pending：
          - pending owner-subscribe → acquire-error(ownerUnavailable)
          - pending resync/read → 对应 error(ownerUnavailable)
          - pending release → release-result ok
       3) 原子更新 record：ownerHostId/ownerWindowId=origin、ownerWindowDetached=false、
          recoverable=false、writeOwner={ 新 leaseId, origin, acquiredAt } → 落盘
       4) 回 takeover-result { ok:true, mode:"owner", ownerHostId=origin,
          previousOwnerHostId=oldOwner }
       5) 旧 owner 若为 retained Host 且已无带只读 lease 的 owner 会话 → onRetainedHostIdle 回收
  → Host B bridge: 清理该会话 readonly 映射/只读订阅映射/unavailable/lifecycle revision/
       revoked 标记；包装器退出只读态，后续写命令/写方法/查询直接走本地 base
  → 不复制任何会话状态、消息投影或第二套订阅；旧 owner 后续帧被 main 丢弃
```

```text
[recoverable / 无 live owner]
Host B bridge: session-resident/takeover
  → main：无 live owner → 直接执行上述 2)~4) 原子转移 → takeover-result owner
```

```text
[握手期间 Host 退出]
- owner Host 退出：cleanup 失败 pending takeover（requester 收到 ownerUnavailable），
  随后按既有 §10 cleanup 删除 record/lease。
- requester Host 退出：pending 标记 originGone；owner 稍后 ok 时旧 owner 已撤销，
  main 清理全部只读 lease（readonly-unavailable reason="owner-takeover"）并删除 record，
  不留半撤销状态；owner 拒绝则无副作用。
```

### 12.3 双写与双转发防护

- 旧 owner Host 在 `owner-takeover-request` 同意时即被本地 `revokedSessions` 标记：
  `sendConversationCommandV4`、`attachment*`、`sendPrompt`、`compactSession`、`goalSession`、
  `closeSession`、`setModel`、`setThoughtLevel`、`setMode`、`ensureSessionReady`、
  `stopSessionRuntime`、`restartSessionRuntime` 命中被撤销会话时以
  `fault.sessionResident.ownerRevoked`（code `sessionResidentOwnerRevoked`）拒绝，不进入本地 base。
- 旧 owner 的 `ownerLeases`/`localOwnerSessions`/binding `ownerSessions` 清空并退订其只读
  base 订阅，`forwardOwnerFrame` 不再转发该会话帧；main 校验 `lease.ownerHostId === sourceHostId`
  且 lease 已被摘除/重建，迟到/旧 owner 帧直接丢弃。
- 是否被撤销仅由 main 的显式转移结果与 owner 握手决定；只有后续再次显式 acquire 成为 owner
  （新 writeOwner）才清除 revoked 标记，不会自动恢复写能力。
- 新 owner Host 在 `takeover-result ok` 后清除 `readonlySessionKeys`、`readonlyLeases` 映射、
  `unavailableLifecycleBySessionKey` 与 `lifecycleRevisionBySessionKey`；写边界不再拦截，
  查询/写走本地 base，不复制 owner 旧投影。

### 12.4 文件与验收

| 文件 | 本切片职责 |
| --- | --- |
| `packages/shared/src/session-resident/index.ts` | takeover / takeover-result / owner-takeover-request / owner-takeover-result schema、错误码、revoked fault |
| `packages/desktop/src/main/sessionResidentHubTypes.ts` | `PendingTakeover` 类型（含 `originGone`） |
| `packages/desktop/src/main/sessionResidentHub.ts` | 显式 takeover 安全门、owner 握手、原子 writeOwner 转移、lease/pending 清理、`describeSession` 可观测 |
| `packages/desktop/src/main/sessionResidentHubCleanup.ts` | 握手期间 owner/requester 退出的 pending takeover 收口 |
| `packages/desktop/src/host/session-resident/owner-bridge.ts` | owner 握手校验（lifecycle 非 starting/stopping）、撤销写/停止转发、退订只读 base |
| `packages/desktop/src/host/session-resident/bridge.ts` | `takeover()` API、takeover-result 清理只读态/revoked 标记、owner 握手消息分派 |
| `packages/desktop/src/host/sessionResidentAgentService.ts` | 撤销会话写命令/写方法拒绝（`fault.sessionResident.ownerRevoked`） |
| `packages/desktop/src/host/session-resident/utils.ts` | revoked 错误构造 |
| `packages/desktop/test/sessionResidentTakeover.test.ts` | 定向回归 6 项 |

验收场景（定向测试 `sessionResidentTakeover.test.ts` 6/6 通过，旧 attach 10/10 + persistence 3/3 通过）：

1. detached owner 接管成功：writeOwner/ownerHostId/ownerWindowId 原子更新并落盘；旧 owner 写
   命令/写方法 `ownerRevoked` 拒绝且停止转发帧；新 owner 写命令/查询本地 base、重新 subscribe
   走 owner 路径。
2. 正常活跃 owner 接管被 `sessionResidentTakeoverRejected` 拒绝；detached 但 lifecycle
   `starting` 时 owner 握手以 `sessionResidentOwnerBusy` 拒绝；失败保持原 owner/writeLease/lease/
   帧转发不变。
3. 其他只读订阅者在接管后收到 `readonly-unavailable(reason="owner-takeover")`，其 pending
   resync/read/acquire 明确收口；旧 owner base 只读订阅被退订；可显式重新 attach 到新 owner。
4. 握手期间 owner Host 退出 → takeover 失败 `ownerUnavailable` 且 record 清理；requester 退出
   后 owner ok → 删除 record 并通知其他订阅者，不留半撤销状态。
5. recoverable 条目显式 takeover 立即接管并落盘，后续其他 Host 显式 acquire 仍只能只读，
   不与 first-wins 冲突。

### 12.5 本切片未完成项

- **自动升级/自动接管**：owner 退出或 detach 不会自动把写 owner 转给任何只读订阅者，必须显式
  `session-resident/takeover` 或显式重新 acquire。
- **owner 主动提前释放写能力的 UI/协议入口**：目前仅支持 detached owner 的握手同意与无 live
  owner 接管；owner 正常活跃时没有 “主动释放但不关闭窗口” 的独立消息。
- **turn 级活跃执行判定**：仅检查 lifecycle `starting`/`stopping` 与窗口 detach，未查询正在进行的
  turn/队列；完整 busy 判定需 services/CLI 暴露只读能力，不在本切片。
- **无缝订阅过渡**：接管本身不把 requester 现有只读 UI 订阅原地改造成本地 owner 订阅；新 owner
  后续显式 subscribe/写命令走本地 base，其他只读订阅者需显式重新 acquire。
- **完整 daemon / 流控透传 / 远程 workspace**：见 §9/§10.5/§11.5，仍不在本切片。

### 12.6 进程启动与观察端口分离（覆盖 §4、§10 的启动顺序）

本机服务进程由进程监管器登记，窗口仅持有当前连接。仍按窗口隔离原生能力与远端连接；**不同窗口不能借用同一份写连接**。同一会话的多个观察者经 Hub 复用原执行者，不能因连接失败启动替代执行者。远端始终由对应 Source Server 管理。

```text
窗口注册 → 查现有绑定 / 尝试重挂 → 等待环境 → 再次裁决绑定与保留进程
  → 无可用宿主才启动：InitLocal（不附首端口）→ 注册进程与路由
  → 宿主已登记且当代页面 dom-ready → AttachServicePort（独立 attachmentId）→ Renderer 收到端口
  → reload / renderer 消失 / 关闭 → 只摘该代 attachmentId，不停止执行者
无 ID 创建 → 原创建回执预留 sessionId → 取得 owner → Worker 准入 → ACK
控制命令到达 → 同步捕获原执行目标 → 查账/准入 → 目标仍有效才可执行
摘窗 → 关闭新请求入口 → 等待既有转发、退订、交接和 CLI 工作结算
  → idle 证明 + 同代无路由 → 停止发布该进程的路由 → Dispose → exit
```

- 保留宿主仍有跨窗路由时不发起会封写的探测。新订阅、无租约的生命周期读取或交接在探测中到达时，由 Hub 登记在途路由，监管器在同一消息通道先撤探测再转发。最后一个路由结算后重新取证；已提交回收的进程在真实退出前保留拒绝新请求的归属屏障。旧证明不授权回收新一代。
- 取消正在等 ACK 的订阅必须同时撤销原 acquire 的关联与可观察 lease。由 owner 处理已发出的退订并等实际结算，不得用迟到 ACK 复活订阅。
- 首次投递端口失败与 reload 失败语义相同：只撤销失败连接，保留进程与路由。启动环境等待期间出现可重挂进程时，不再另开 Worker。保留进程优先选择已有目标 workspace 的执行者；不得据此授予其他进程的会话写权。
- 原连接撤销不等待跨进程 GC。Host 的空闲判断覆盖原连接清理与来自 Hub 的在途工作；排空期间不得发起新的只读物化或接管。收到空闲证明后，先在同一轮裁决中撤下可发现路由，后通知进程退出，防止退出间隙签发新租约。
- 验收：两个窗口竞争同一冷会话只发布一个实例；创建预留后竞争失败不能发命令；停止请求查账期间换轮不能误停；启动等待与关窗交错、首端口投递异常、旧 Renderer 迟到关闭、最后一次退订尚未结算、回收与新挂接交错，均不能导致双写、误杀或悬空连接。本节为验收约束，不代表运行结论。

## 13. 执行端空闲交接与后台保活（覆盖 §10、§12 的旧判据）

### 13.1 重挂提交边界

```text
新主窗 → Hub 校验 detached、原 child、目标空位、无接管和回收屏障
      → 安装可撤销的原生绑定（数据库启动中继、导航）→ 撤销原探测 → 同步复核原登记
      → 发布窗口路由与原租约元数据 → 连接当代页面
      ↘ 绑定失败或复核失效：撤销本次监听，不动其他绑定或原宿主的保活
```

- 同一个 Host 不能从仍打开的窗口被重绑，也不能在已提交空闲回收后复活。摘窗保留原执行预留，接回时不重新注册进程、不换写租约；物理绑定失败不得提前消费保留记录。关窗后的工作探测与回收按具体 child 和本次摘窗关联，旧窗口关闭回调不得摘掉同号新窗口。
- 恢复目标只从已登记主窗口中选择，辅助窗口不接收会话或打开文件请求。崩溃提示只对发起时的页面有效；重载、恢复或再次崩溃使旧提示失效。异步建窗结束后再判定是否还需无窗退出。
- 验收：目标窗口已占用、绑定返回失败或抛错、绑定中原进程退场，均不发布失效路由；失败后仍能用同一租约重新挂接；已确认回收时拒绝再绑；同号后继窗口不受旧回调影响。

### 13.2 后台派发的归属裁决

```text
Scheduler(runId, targetTaskId?, workspace) → 已发布的本地 owner 或当前环境的可用入口
  → 原通道撤销空闲探测 → CronRun → Host 占用在途操作 → CLI 原准入路径
  → 派发结算 → 重新询问空闲；真正执行结束前不能回收
```

- 本地已绑定任务必须命中同一工作区的当前执行者，含无窗口的保留 Host。接管中、已提交退出、身份不合、目标不可用时不得改投其他进程。未物化任务只选可用入口，不因调度行为给窗口分配第二份写租约。远端请求只交给其真实连接，不能同路径猜测或落入本地执行。
- 本地运行租约（`TaskRealtimeBus`）与会话写归属（`SessionResidentHub`）在签发前互查。已有运行不能被另一 Host 的首次订阅接管，已有会话不能被另一 Host 的运行请求抢占；交接封写期间拒绝启动新运行。在途控制命令与点对点消息用原请求关联，重复请求不得覆盖既有等待者，迟到回包不得结算同 ID 的后续请求。远端运行仍归远端权威。
- Main 只作物理路由；保活依据来自执行端，不能以窗口、进程 PID 或调度成功替代执行事实。无入口时明确返回未派发，不能把派发回执当成任务完成。验收覆盖两个窗口不同 owner、零窗口保留、接管与回收期间拒发、同路径不同环境。
- `TaskRealtimeBus` 签发运行租约后同步回投结果；若 `postMessage` 同步抛错，只撤销本次确实新建且仍由该次签发持有的 lease，不得删除已有 lease 或重入签发替换的 lease。镜像批次只是执行事实的投影：终态仍须 flush、清理批次与 timer，并释放与该终态相匹配的运行 lease；重入投递不得让旧终态 flush 误删后继 lease。

### 13.2.1 Fork / side chat 子 Runtime 生产归属（H44）

fork 与 `selection_side_chat` 都是父会话命令产生的持久 child，但 child Runtime 在创建命令返回前落在父会话所在的 Host。父会话的 `writeOwner` 是唯一写所有权；child 不得再向 Hub 申请一份独立写租约。否则 child 在 Hub 尚未知晓的窗口交错中会被另一 Host 当成冷会话 first-wins，形成两个物理 Runtime 写同一 child。

```text
父 owner lease
  → Host 在 child commit/runtime materialize 完成后登记 child binding
  → Main 校验 parent ownerHost + parent writeLease + workspace
  → { childSessionId → parentSessionId, hostId, writeLeaseId, bindingGeneration }
  → child subscribe/Cron/写请求均复用父 Host 归属
```

- Hub 在唯一 `sessions` 注册表中记录临时 `childOf`，由 child ID 定位并严格复核 workspaceKey；字段为 `parentSessionId`、`parentWriteLeaseId`、`kind`（`fork | selection_side_chat`）。child 的 `writeLeaseId` 槽位传输单调的 binding generation，只能依附该父代、不可独立接管，不是第二份可持久化写权。此记录不进入重启快照。Host 退场后，child 只能按显式 cold acquire 重新建立归属。
- 新 CLI 通过 `runtime/capabilities.sessionChildBinding` 声明支持。Host 在派生命令上移除调用方自报的 `residentChildBindingId`，仅在有可信进程内绑定回调时注入一次性关联号。CLI 在 durable commit 和 Runtime 注册后、侧聊首输入前，以 `session/bindChild` 反向请求 `{ bindingId, sessionId, childSessionId, commandId, kind }`，只接受 `{ bound: true }`。Agent 复核同一条物理连接、父会话与在途命令，登记 child 的 Worker 路由，等待 Host 确认。关联号不是业务幂等键，不能落入持久命令身份。旧 CLI 不宣称可在首输入前确认。注册失败保留已提交的 child，不重复创建，不在未知归属下启动新输入。
- **CLI 实现边界**：`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4` 的 fork/side handler 只把命令信封中的可选 `residentChildBindingId` 传给 `zcode-protocol/v4-bridge`；bridge 先完成 durable commit 与 child Runtime materialize，再用 `context.requestClient` 等待 `session/bindChild` 严格回执，side chat 必须在该回执之后才做首输入 admission / `startPromptTurn`。没有关联号时保持原调用路径，不发送握手。注册或绑定失败均保留 PONR：child 与可恢复失败事实不回滚；side chat 不得启动首输入、不得伪造 accepted input；同一 `(parent, commandId)` 的重复回放只读既有命令事实，不重新创建 child 或重复消费关联号。

- Host 到 Main 复用严格校验的 `Acquire(writeOnly, childOf)` / `AcquireResult`，此分支仅继承现有父权，不进入普通 first-wins。`OwnerUnavailable` / `OwnerRelease` 按原 binding generation 解除关联；旧代通知和历史 duplicate 不能重新绑定已释放的 child。交接、关闭或删除前，旧 Host 必须封住整棵子树，逐个由 CLI 确认空闲释放；未能确认时不得交出旧主。已卸载的子 Runtime 可以从原归属重新物化，不能以一次停止通知推断写权已消失。
- Host 只在 child 已经 durable commit 且 child Runtime 已在本 Host materialize 后登记。登记请求必须携带父 session、父 `writeLeaseId`、child session、workspace identity/path 与 child kind；Main 复核父记录仍由该 Host 持有且 lease 未变。相同 `(parent, child, host, writeLeaseId)` 重投幂等；父代、workspace 或 Host 不一致直接拒绝，不能覆盖既有 binding。
- 同一 Host 对 child 的 subscribe/写准入视为父 owner 的继承授权，不产生第二份 lease；其他 Host 对 child 的 subscribe 只能建立 readonly lease，并沿 child binding 转发到绑定 Host。binding 存在时不得按“无 session 记录”走 first-wins acquire，也不得让另一个 Host 取得 child owner。
- child 写请求、Cron 派发与父 owner 使用同一 Host/lease 代际校验。父 owner 被撤销、takeover、Host dispose 或 child binding generation 过期时，旧 Host 对 child 的写、转发和绑定回调一并失效；迟到 bind/unbind/ACK 不得污染后继 binding。新 owner 不自动继承旧 child Runtime，必须等旧 binding 收口后按显式流程重新建立。
- 父 owner takeover 的 busy 判定必须覆盖其全部 active child binding；任一 child 有执行、排队、审批、排空或不确定收尾，均返回 `sessionResidentOwnerBusy`。不能只检查父 session 的 `ready`，也不能把 child 留在旧 Host 后替换父 `writeOwner`。
- `decorateLocalAgentService` 在进程内构造的后台门面可以复用同一 bridge 上已发布、未封写且未撤销的当前 grant；没有 grant 时仍要正常申请，不给 detached Host 冷启动特权。RPC attachment 始终以自己订阅或首次写入取得的 grant 为准。摘窗后，已有 owner 的首次内部任务可写，未准入端口即使同 Host 也不得借权。
- retained detached Host 已绑定 child 时，Cron 目标命中该 child binding 后直接复用原 Host/Runtime；不得重复 acquire、不得新建第二个 child Runtime，也不得改投其他 Host。Main 先取消该 Host 的 idle probe 并把本次 Cron 记为 Host work，再发送 CronRun。TaskRealtime 的镜像租约只在启用镜像的路径生效，不代替 resident 写权、CLI 运行预留或真实执行完成。
- 关闭 child、child Runtime 正常终止或 Host 明确收口时，Host 以原 `bindingGeneration` 调用 unbind；Main 仅在 parent/child/host/generation 全匹配时删除 binding。删除父 session 或父 owner 释放前，必须先处理全部 child binding，不能留下无主的物理路由。

H44 验收场景：

1. parent owner 在 Host A 创建 fork/side child，child 尚未被第二窗口订阅；Host B 先订阅 child 只能 readonly，不能成为 child owner；Host A 的 child 写入仍成功。
2. child 创建 ACK、child subscribe、Host A detach/rebind 与 Host B acquire 交错；同一 binding generation 下不产生第二个 owner，旧 generation 的迟到回包全部丢弃。
3. child 仍有 active turn、held queue、permission/elicitation、draining 或未知收尾时从父 session takeover，必须 busy 拒绝；父/child binding 保持原样。
4. retained detached Host A 已绑定 child 且 Cron 目标为 child；派发复用 A，不重复 acquire，不改投 B；A 已提交退出或 binding 失效时只退避，不改投。
5. child Runtime 正常结束后 unbind；随后另一 Host 才能按显式 cold acquire 建立新的 owner，旧 unbind 重放不得删除后继 binding。
6. `editUserQuery` 仅在 `payload.replacementKind === "createSelectionSideSession"` 时按 `selection_side_chat` 绑定，与直接创建侧聊共用同一父命令准入、可信反向关联及首输入屏障。保留原编辑命令、目标行、CAS 和命令号，不改写成第二次创建。绑定失败不能启动侧聊首输入；同号重投不重复登记或执行，其他窗口先打开 child 仍为只读。普通编辑、缺省类型、目标命令以及仅正文提到 `/btw` 均不得因此登记 child。

```text
编辑原消息 → 父写权校验 → 仅精确的侧聊替换进入原 withSessionChildBinding
  → CLI 校验编辑目标并提交 child → session/bindChild → 原父代确认 → 才允许 child 首输入
  ↘ 普通编辑沿用原命令；父代失效或关联不符拒绝绑定，不借用新窗口的写权
```

- 同号在途重投先合并，再判断目标是否在线；Host 退场只按原发起端的关联号返回未知结果。每次 Cron 派发使用独立投递号，回执必须同时匹配原物理进程、runId 和投递号，不能让重试复用的 runId 接受上一轮回执。发出后进程退出不能作为安全重试证据。
- 定时派发从已认领记录捕获 `attempts`，固定模型、running 回执和终态沿用同一 `expectedAttempt`；旧尝试的晚到回执不得写到下一代。远端只读镜像一旦取得运行租约，首条发布、订阅失败和发送结束均须释放，不能因此重发命令。
- 同一 Host 收到相同 `runId`、工作区和意图的并发请求，仅共享原派发结果，不创建第二个任务或监听；不同意图拒绝且不得代原请求解锁。手动运行与定时派发共用不确定性边界：发送前的确定失败按失败清理；已发送却无法查明结果时不伪报未派发，不以回执丢失为由提前解锁，由原终态或既有失联认领恢复收口。原远端连接关闭后撤销该代本地监听和续租，不切到同路径的后继连接消费回执。
- **Host 结算屏障**：`runId` 通过共享 `parseAutomationRunId` 解析并与 `automationId`、工作区、已认领记录核对。成功派发的重投只返回已登记目标，不新建任务、不重复改变设置或发送。已有运行结果但缺少派发确认时不得认作安全重试。只有原订阅可消费该次 `inputId` 的终态；结算、手动锁释放和未读回写均属于后台工作，最后一个窗口关闭或最后一条订阅释放不等于已落盘。迟到发送错误不覆盖已收到的真实终态。

```text
认领 → 原目标校验 → 订阅并发送 → 按 inputId 认领一次终态 → 移除原监听
                                  → 台账结算 / 未读写回均已结束 → 再询问空闲
迁移 / 点对点消息 / 远端配置派发 → 同步登记工作 → 等待真实调用 → 结束登记
```

- 验收：正在回写终态时关闭最后窗口、同步回放终态、重复回执、旧发送晚失败、同 runId 不同 workspace、迁移未结束和后台消息在途时的探测，均不得误退、串账或重复执行。成功的空闲回执若未能同步提交回收，后续必须重新取证，不能复用已撤销的证明。
- SSH、WSL、Docker 只使用初始化时发布的同一个物理连接管理器；首次连接、启动恢复与重连都使用同一套 Desktop 回查、工作流模式同步和 release 解析。取消或关闭后不补建另一个 manager。绑定从原 logical session 取 generation，登记工作区之后再复核；迟到结果不得删除新代的 Controller 数据。
- **端口与连接代**：Registry 批量撤销或同号替换时，以原物理绑定是否仍为当前对象决定准入；不能等所有端口的 `dispose` 回调跑完才拒绝旧调用。Task 经 Controller 间接执行组织态操作也必须使用当前端口的 Controller，异步解析地址后不能借进程共享门面继续写入。端口专属媒体和附件传输清理计入在途工作。
- 远端首连从连接登记到 Controller 替换和回执发出都在同一次 Host 工作内。启动发现不阻塞本地首帧，但初始化、发现和重连不得跨 Host 关闭或服务换代继续提交。验收包括：批量撤销中重入 RPC、地址解析中换端口、远端首连中关窗、目录初始化期间显式退出、换代后旧连接迟到成功。
- 单个订阅进程失联不阻断其余广播和租约清理。镜像批次和重放上限按序列化后的 UTF-8 字节计算；前缀一旦丢失，不保留不可独立回放的尾部。重新进入工作区或同名新进程订阅时，收到完整前缀或带当前水位的缺口通知。
- 探测超时、撤销失败或重挂中止均不得使用旧空闲证明；保留原进程，撤销成功后重新取证。验收含同步回执、撤销失败后旧空闲回包、两次派发同 runId 及重复/迟到回执。

### 13.3 执行与路由边界

- Main 和执行 Host 共用只读目标校验；执行端还要按原 lease 对象、连接与 owner 复核异步结果。订阅、查询和重同步沿用服务端授予的连接；无 lease 只允许 lifecycle 探测，不给写权限。取消在途订阅后，实际 ACK 或退订结算前不得交接执行者。
- `ownerUnavailable` 是上代挂接失效的缓存，不是新实例的运行故障。普通刷新不能绕过它；仅显式重新挂接或接管后的 `resetLifecycle` 可忽略预查中这一种旧错误，重新 acquire 并等待新首帧。真实停止、其他故障和本轮新到的失联事件仍中断挂接。重新挂接失败保留重试入口，不自动重放写请求。
- UI 的 workspace transport 在本地沿用路径兜底；远端从当前服务绑定透传 `workspaceIdentity` 和 `remoteSessionId`，连接换代更新物理路由但不从路径猜测连接。验收包括同路径不同连接与原连接迟到回包。

- 同一服务实例的 Source HTTP/WebSocket 和 trusted relay 以原始 Agent（非逐连接的资源包装器）为写权边界。External HTTP 的短请求作用域沿用服务端登记的连接存活信号；单次读取、观察结束不释放同一连接的写权，真正连接注销或过期才撤销。不同进程仍需经过 CLI 执行预留，不能据此宣称已跨进程代理。
- 无 ID 创建沿用同一进程内创建准入上下文：服务准备真实身份 → 绑定本次连接的写权 → 首条命令准入。上下文在消费时隔离，不继承给无关嵌套调用；不从 wire 接受自报 owner。验收覆盖两个 relay 包装器同一 Agent、同连接跨请求续写、另一连接拒写、过期后旧请求迟到、无 ID 首写与显式 ID 一致。

**进程间底线**：同一 `sessions.sqlite` 的同一 `sessionId` 只能持有一个运行预留，覆盖 Worker、独立 CLI/TUI 和共用连接的后台根。复用已发布实例不二次登记；另一次物化即使来自同一连接也必须拒绝。以 SQLite 写事务串行校验永久删除及已有 presence，只有 PID 明确不存在才清理残留，不根据超时抢占。每次登记返回独立释放句柄，启动失败或 Runtime、投影与收尾全部结算后仅释放该代；旧句柄重放不得删除后继。无需改库基线。

```text
历史激活 → 取得执行预留 → 重新读取持久事实 → 仅首次冷恢复传 coldRecoveryOwner
         → 未知副作用显式呈现，不自动重发 → 发布 ready → 关闭排空 → 释放预留
并发竞争者 → 未取得预留 → 不启动、不修复 ledger、不释放胜者
```

历史只读、普通 warm resume、导入、刚写入 initialInput 的 fork 均不得清扫已接受命令。验收覆盖同连接重入、双连接竞争、明确死亡与不确定存活、启动失败再试、旧代迟到释放、删除屏障。

```text
首写或订阅 → 服务按执行环境 + workspace + session acquire → owner 才能交给 CLI
本地只读窗口显式接管 → Hub 保留原归属并串行握手 → owner 封新写
  → 原 Worker session/releaseIdle → 生命周期同步占位并等待关闭结算
  → 成功才撤销原 owner、替换写租约 → 请求端重新订阅 → 恢复编辑
关闭窗口 → 解绑端口，保留执行宿主 → ProbeHostIdle(requestId)
  → Host 暂封新请求 → 所有当前 Worker workspace/checkIdle → 复核进程与操作代
  → 同一 detach、无租约且确认空闲才回收；重挂/未回收取消探测并解封
```

- `getSessionAccess` 只返回当前本地连接的 `owner | readonly | unavailable`，查询不取得写权。`takeoverSessionOwnership` 不接受调用方指定旧 owner、权限或租约。无订阅首写也必须 acquire，不能因不在只读集合就直写。多 attachment 分别释放自己的订阅，旧租约不能撤销新 owner。
- `session/releaseIdle({sessionId}) → {released}` 是 Host 内部能力，不在 Renderer RPC 上发布。只访问当前 Worker，不启动新进程。检查持久性、启动/停止/恢复预留、在途请求、准入、后台执行、审批、队列和投影收尾；只读观察本身不是工作。检查和启动释放之间不得让出执行权。空闲卸载不删除持久数据；失败、旧协议或无法确定归属不得当作成功。
- `workspace/checkIdle({}) → {idle}` 只读，不占驻留操作、不续期、不触发加载。窗口回收必须聚合所有当前 Worker 和 Host 自身工作，进程更替、旧响应、查不到状态、超时都不能授权回收。显式退出仍按既有退出流程。释放准备态只向原连接请求关闭 `deferred`，不得按独占/共享模式销毁工作区。
- 验收：同一 ready 会话在有后台工作、待交互、排队、排空中分别拒绝交接，清空后只关闭目标实例一次；空闲探测不阻塞自身；一忙一闲不得回收整个 Host；重挂与迟到空闲响应竞争时保留新窗口；接管失败保持原只读视图，成功按新订阅编辑。

### 13.4 Hub 同步交错与发布验收（覆盖前文早期切片的清理、回收和落盘时序）

Main 只有 `SessionResidentHub.sessions` 裁决本机逻辑归属；运行租约只向 `TaskRealtimeBus` 查询，执行、业务队列及排空仍归 Host/CLI。沿用现有监管回调、严格消息信封和两端投递模式。以下均为可复现验收条件，不代表已执行。

**物理进程与窗口连接分开验收**：以 `hostId + child` 登记一次进程，窗口映射只描述这一代挂接。相同 workspace 的多窗打开同一会话时，原实例仍由原进程执行，第二窗的订阅、查询和恢复只转发，不能在第二窗为该会话另起 Worker。后台已有目标按精确归属路由；未物化目标优先选择同工作区已发布且可准入的执行者。窗口关闭先撤观察端，再按原 child 重挂，不以工作区相同为由替换活跃窗口、借用其写端口或认领另一会话。

```text
本机启动目标 → Main 登记物理 Host → Hub 同步认领可选预热（workspaceIdentity.trim() || workspacePath）
  → 已有同工作区 live owner / 预热占位：保留存储目录，显式空预热名单
  → 首个占位：仅该 Host 主动 initializeWorkspace；其它 Host 仍可在真实本地需求时按原路径初始化
换页 / 重绑 → 原进程、独立端口和可信连接；已发布会话按 Hub 转发，旧页回包不进入新页
```

预热占位仅消除本机启动时的推测性重复初始化，不是服务就绪、会话授权或 Worker 存活证明。占位只归原进程，重绑不更换，回收中不再参与，真实退出后移除。没有预热名单的旧入口仍按单个工作目录处理。验收：两窗并行冷开一处只有一个主动预热，工作区身份不同各自预热；原进程退出后可重新占位；已有会话即使没有预热占位也不再主动预热。后台订阅只能复用**已发布**的同代 grant，旧 runtime 的订阅 ACK、撤订、resync 和反向绑定不能落在后继。预热与下面的执行授权相互独立。

### 本机多窗口执行通道（R14，验收合同）

```text
Main Hub 登记实际 child → 按本机启动环境同步选执行根 A → InitLocal 前向 A、B 配对私有执行端口
窗口 B 的 Session / Task / Agent → B 的原连接 → 私有白名单 RPC → A 上 B 专属连接门面
  → B 专属 resident bridge → Main 校验 A + B 路由代 → 按 B 的真实 owner/lease 裁决
  → A 的原始 Agent → 按 workspaceIdentity?.trim() || workspacePath 分区的原 Worker / CommandInbox
关闭 A → B 的执行通道阻止回收 A；关闭 B → 封其端口、等待转调与实际 Worker 探测
  → B exit 清租约和通道 → 若 A 也已摘窗，重新探测 A，确认无在途再 Dispose
```

- 物理窗口 Host 与执行根分开登记。相同本机环境（设备、启动目录、运行环境及内置配置来源）只发布一条执行根地址，包含启动中；不同工作区仍交既有 Agent 选择实际 Worker。就绪前不得改投窗口自身，通道失效不自动重发或降级为本机直写。只传执行白名单，不传完整服务集合、远端 registry、终端、浏览器、插件页面或 MCP 授权。无本窗有效 grant 的本机浏览器反向调用拒绝。
- 主窗口、手机及内部调用的身份来自窗口 Host 私有通道，而非 Renderer 参数。每次挂接独立连接代和执行侧订阅作用域；解挂立即撤销新请求，已准入操作及清理仍计入工作。执行侧按来源 Host 复用原 bridge，不合并两窗写租约。创建预留、派生绑定、订阅冷开与显式接管在执行进程内走原门禁；会话帧只交一次，只读仍经 Hub。跨 Host 投递和回执在途必须同时阻止 Main 与 Host 采信空闲证明。
- 首次挂接须同时等到本机数据库 ready 与执行端 RPC Initialize；两者到达次序任意。只发布仍在暂存表内的原端口，先撤销再就绪不得产生 RPC；根失联时关闭未发布端口，不得借同名后继恢复旧授权。远端重连不走这个通道，物理连接换代事件只能发布当前 Manager 仍登记的原连接。
- 受管工作树卸载是 Host 内部调用，不是页面命令。检查原发起连接仍有效后，经内部专用连接询问真正持有会话的执行根，保留 busy 裁决；页面连接不能直接发起目录级释放。终端依旧按窗口隔离。
- 验收：A、B 并发冷开（含无预热）并实际 initializeWorkspace；两窗分建不同 ID、订阅同一 ID，前者的 initialize/create 只进入 A 的同一 Agent，后者仅一写，B 不能冒用 A 或旧端口。不同环境、远端及原生权限不串；以真实 Worker 启动记录和双向命令回执核对，不以预热次数代替。分别先关 A、先关 B、再关最后窗口，验证另窗能继续写、自身端口不能复活，后台忙或投递未结算不回收，排空后只释放一次。

```text
原 child / 窗口 → 核对 workspace、原写代与运行租约 → 占位（冷开）或封整树（接管）
  → 原 Host 确认卸载（仅 live 接管）→ 同步摘旧树及全部关联 → 回投新 grant
  → 成功才发布新代；失败不复活已卸载实例 → 原接收端结算旧请求 → 仅根归属快照
跨 Host 路由 → 登记关联 → 撤原探测 → 复核关联与物理进程 → 转发 → 结算 / 退订
  → 最后一条路由退出同步投递栈 → 重新取证 → 提交回收 → 真实 exit 解开屏障
```

1. 两窗冷开、恢复条目改路径、同 Host 重入重试：仅同 workspace key 能恢复，live 目标还要与原路径和规范化 identity 相符。回投中同代重试已成功或原进程退出并由后继重开，外层抛错不得撤掉胜者。未发布的 grant 不供其他 Host 路由、不落盘；首订失败时只有待确认的观察者不能阻止释放，迟到 ACK 不复活归属。
2. 两个 requester 同时接管；父、子、孙中任一在运行、登记或退订未决均不得发起交接。握手期间整树拒绝新准入、重挂和派发；拒绝保留原代，成功先摘全树旧关联再允许回调重入。请求窗退出再重挂、回包后转发抛错或新 grant 投递失败均不得重复结算、误授后继窗口或复活旧主。只有成功的根 requester 静默摘旧观察，子树观察者仍收失效。
3. 同号窗口、同名 Host 和同一 child 不得通过重复登记覆盖存活绑定。退出、摘窗及重绑安装中重入时，只操作原登记和原窗口代；旧进程的一批失效通知不得送往同号新进程。`stopping` / `faulted` 只撤观察者，关闭、删除和有效释放按原代级联；进程 Dispose 到真实 exit 之间不另授 owner。
4. 同 Host 两条只读 lease：订阅成功回投失败或帧投递失败只摘对应 lease，收口其等待者并向原 owner 退订一次；错误主题、旧代 ACK 及迟到帧不转发。转发同步回执后再抛错，以已结算结果为准。取消探测期间撤销请求不得再转发；退订回执前、最后一条路由回投中不能回收。唤醒探测不等于提交 Dispose。
5. 注入 store 在 `save` 内重入另一轮变更、冻结或清空：上一轮返回后必须以最新快照为准，冻结保留调用时快照，清空优先且不回写；写失败不把快照记为成功、读写异常不影响内存归属。重启仍只得到可恢复元数据，不恢复 child、只读 lease、待处理请求或业务状态。

#### 13.4.1 执行端口与调用范围（2026-12-27）

修复原因（2026-12-27）：只把 Agent 方法交给执行根，未带上来源窗口连接号，异步回调无法核对原挂接；名单漏项还会让窗口回落到自己的进程。`sessionResidentAgentService.ts` 通过 `host/session-resident/index.ts` 使用原 bridge 和写权校验，不再登记连接。

```text
接入 Host 的 open → 返回原 id、service、dispose → 私有通道按原 id 取已校验 entry
  → 核对方法、entry.origin 和全部本机目标 → run(agent, request, isCurrent, entry.origin, id)
  → 调用时复核原连接 → 原 scope / 只读转发 / 写操作准入 → 关闭后旧回调不得借用新连接
```

- `releaseSessionsUnderDirectory` 仅限 `internal`；接管仅限 `desktop`。归档预检（含 `previewSessionDeletions`）、删除、项目测量与清理、可能申请工具权限的 `getPluginMentionItems` 限 `desktop` / `internal`，不授给 `observer`。原只读 `attachmentPreviewSourceV4` 继续按原连接和会话转发，不扩大附件权限。顶层、嵌套 workspace 和批内每个目录都不得夹带远端目标。
- 验收：两端同号但不同来源不能混用；直调受限方法须在触及执行端之前拒绝。只读端不能调用插件工具或清理会话；批量清理沿用原父树写权和释放屏障，一批只提交一次，只有 `deleted` 根撤销，`kept` 和 `failed` 不误撤。仅清理目录时不为目录申请会话。预览与测量不签写权，不把关闭、删除或内部能力加入只读转发名单。

### 13.5 本机窗口接管、只读提示与手动重连（2026-12-27）

修复原因（2026-12-27）：多窗共享执行根后，原执行者交接时的 `stopping` 能从底层广播直接抵达只读窗口，早于接管结果撤掉原订阅。成功回执因此无法重挂，旁观窗口也会把原窗口的停止误认成本机故障。以下约束覆盖 §4.4、§12 的早期切片。

```mermaid
sequenceDiagram
  participant A as 原窗口 A 的执行端
  participant H as Main Hub
  participant B as 只读窗口 B / SDK
  participant C as 旁观窗口 C / SDK
  B->>H: 用户点击接管，沿原窗口的有效只读订阅请求
  alt 原窗仍打开、执行中或未确认空闲
    H-->>B: 拒绝，保留只读订阅，继续显示原会话更新
  else 原窗已关闭且执行端确认可以交接
    H->>A: 封写并释放原实例
    Note over A,C: 旧实例停止只交原写端，不得提前撤销 B、C 的观察
    A-->>H: 原实例已释放
    H-->>C: 原观察失效，保留历史，等待用户重新连接
    H-->>B: 接管成功，仅变更归属
    B->>H: 原 store 显式重订阅，强制取新快照
    H-->>B: 新订阅 ACK、首帧、同代 getSessionAccess 确认 owner 后才能编辑
    C->>H: 用户点击重新连接，只重订阅并核对权限
    H-->>C: 新只读订阅和真实更新，不接管、不重发
  end
```

- 主会话和分屏沿用 `SessionPane` 当前服务、工作区身份、会话、订阅代和 `useDesktopSessionAccess`。只读窗口保留历史、实时输出和活动详情；不显示输入、停止、取消后台工作、编辑或审批入口，Escape 不写。仅本机桌面可编辑目录中的有效只读会话提供显式接管；只读详情、依附父会话的侧聊、远端、手机和独立 Web 不提供本机接管。失联、查询失败或新首帧前不得凭旧画面恢复编辑。
- Host 仍使用原端口的订阅和授权记录。只读端的失联由 bridge 按只读路由通知；不得用共享执行根的原始生命周期代替。进入本端口新 owner 订阅后，真实停止与故障仍须生效。请求中不重复接管，明确拒绝保留原流；结果不明、连接或租约失效只提供重新连接。重连使用 `forceSnapshot + resetLifecycle`，不重试初始化或发送旧命令。过期回调不改变新会话。
- 提示说明当前窗口能做什么、何时再试。仅当前可用投影的 `backgroundWorks` 有 `running` 项时提示后台仍在执行；父轮结束不代表后台完成。忙拒绝是上次请求的结果，不得把已结束的工作永久说成运行中。断线只说明消息可能不是最新的，不断言执行已停止。界面文案不要求理解进程、租约或协议错误码。
- 待验：沿用 SRA01/02/04 的 `conversation-session-close-confirmation` 候选和受控流。B 忙拒绝后仍收到原行尾文；A 释放时 B 一次接管、一次新订阅，确认后可续发；C 保留原行且无写入口，显式重连后只读、活窗接管被拒仍收到 B 新回复。另验后台独占期间的提示、不可取消和接管拒绝。以上是验收条件，不是通过记录。

### 13.6 C10 普通用户接管入口与状态合同（2026-12-27）

本节把协议能力翻译成普通用户能理解的产品入口，避免把 Host、lease 或 runtime 术语泄漏到界面。

#### 普通用户入口

- 入口是会话内容区顶部的状态提示，而不是设置页、窗口菜单或自动弹窗。只读时显示“此窗口只能查看会话和新消息”；只有**本机桌面、当前有效会话、当前 attachment 持有有效只读 lease、非远程 workspace、非父会话依附的侧聊**才显示“接管会话”。
- 接管按钮只代表“请求原窗口释放后由当前窗口继续使用”，不承诺立即成功。按钮执行期间显示“正在请求接管…”，禁用重复点击；不提供强制夺取、跳过忙检查或按旧画面恢复编辑的入口。
- 远程 workspace、手机/回放端、独立 Web、只读详情、父会话依附的侧聊和没有有效只读 lease 的窗口不显示接管入口。它们仍可显示历史与真实更新，但只能使用“重新连接”或返回原窗口。
- owner 忙、拒绝或结果不明都不把只读窗口变成可写。结果不明只显示“连接可能不是最新，请重新连接”，不重试 takeover、不重放旧输入；明确忙拒绝保留原只读订阅和实时尾帧。

#### 状态所有者

```text
SessionResidentHub.sessions
  └─ 唯一权威：writeOwner、ownerHostId、readonly lease、接管 pending
Host session-resident bridge
  └─ 传输适配：本 attachment 的 lease 绑定、请求关联、原订阅退订/重连
ConversationProjectionStore
  └─ 展示事实：已收到的历史、帧、lifecycle revision、当前 subscription generation
SessionPane / session-resident UI
  └─ 产品投影：根据 service access + 当前 projection 决定按钮、只读门禁和提示
```

UI 不保存或推断写 owner，不从 `focused`、旧 snapshot、`ready` 或后台任务父轮结束推断可写；所有写操作在事件执行时再次检查当前 attachment、subscription generation 和 `canWriteSession`。`backgroundWorks` 仅从当前真实 projection 中筛选 `status === "running"` 的条目，历史快照断线时不得把旧 running 当作仍在执行。

#### 接管、重连与提示时序

```mermaid
sequenceDiagram
  participant U as 用户 / 当前窗口 B
  participant P as SessionPane + session-resident UI
  participant H as Host bridge
  participant R as SessionResidentHub
  participant A as 原 owner Host A
  participant S as ProjectionStore

  U->>P: 打开已有会话
  P->>H: getSessionAccess（只读查询，不授予写权）
  H-->>P: readonly / unavailable / owner
  P-->>U: 展示历史、实时更新和只读提示；只在合格本机只读 lease 显示接管
  U->>P: 点击“接管会话”
  P->>H: takeoverSessionOwnership（当前 lease + 当前 attachment）
  H->>R: session-resident/takeover
  alt 活跃 owner、工作未结束或无法确认
    R-->>H: 明确拒绝（ownerBusy / takeoverRejected）
    H-->>P: failed；原只读 lease 不变
    P-->>U: 保持只读，说明何时可以再试，继续收原尾帧
  else detached / recoverable / 无 live owner 且释放条件满足
    R->>A: owner-takeover-request
    A->>A: 封写，检查整棵 child tree，确认 released=true
    A-->>R: owner-takeover-result ok
    R-->>H: takeover-result owner（原子替换 writeOwner）
    H-->>P: 接管成功，但仍未恢复编辑
    P->>S: connect({ forceSnapshot:true, resetLifecycle:true })
    S-->>P: 新订阅 ACK + 首个真实快照/帧
    P->>H: 同代 getSessionAccess
    H-->>P: owner
    P-->>U: 允许编辑；不重发旧输入
  end

  alt 连接或回执结果不明
    H-->>P: unavailable / disconnected
    P-->>U: 消息可能不是最新；只提供“重新连接”
    U->>P: 点击“重新连接”
    P->>S: 仅显式重订阅，forceSnapshot + resetLifecycle
    S-->>P: 新代首帧后重新判断权限
  end
```

- `failed + ownerBusy` 是上一次接管的结果，不是永久的“任务仍在运行”事实；下一次 access 查询必须重新取证。`disconnected` 只说明当前消息可能不完整，不说明执行已停止。
- 接管成功回执与新订阅之间保持只读；只有新 ACK、首帧和同代 owner 查询全部成立才解除编辑门禁。任何旧代回调不得改变新代 UI。

#### C10 验收场景

1. 当前窗口以本机只读 lease 打开会话时，用户能看到历史、实时输出和活动详情；只显示接管按钮，不显示输入、停止、取消后台工作、编辑或审批入口。
2. 活跃 owner 或后台工作未结束时点击接管，收到明确忙拒绝；原只读订阅继续收帧，按钮可在重新查询后再次尝试，不能自动升权。
3. detached owner 释放成功后，接管请求只变更写归属；当前窗口先强制快照重订阅，首帧和同代 owner 确认前保持只读，成功后才能发送新消息。
4. owner 失联、接管回执丢失或新订阅失败时，保留最后一次真实投影并显示重新连接；不伪造停止、不重放旧命令、不把旧 running 后台条目永久显示为运行中。
5. 远程、手机、独立 Web、只读详情和父会话依附侧聊均没有接管按钮；同一会话的其他只读窗口在 owner 接管后收到不可用提示，显式重连后仍只能只读。

#### C10.1 已确认的 access refresh 取证缺口（2026-12-27）

- `ownerBusy` 只表示最近一次接管被忙条件拒绝。当前窗口再次显式查询 `getSessionAccess` 时，即使角色仍为 `readonly`，也必须清除旧的 `ownerBusy` 展示标记；状态可以继续保持 `failed` 以保留重试入口，但不得继续把上次拒绝显示成当前运行事实。
- access notice 的更新比较必须覆盖 `notice state` 和 `ownerBusy` 两个字段。禁止以“状态未改变”为由跳过这次投影更新；禁止由该刷新自动获得 owner、重发接管或绕过当前 attachment/subscription generation。
- 该修复属于 UI 对既有 Host bridge 结果的投影修正，不新增第二份 session/lease/queue/运行状态。后台运行提示仍只读取当前 live projection 的 `backgroundWorks.status === "running"`。

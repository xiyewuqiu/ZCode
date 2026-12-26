# 会话常驻注册表与第二窗口只读 attach（Wave 2 最小正确切片）

关联：`docs/specs/desktop-agent-evolution.md` §7「会话常驻 server / 只读会话旁路（原 1.4）」。
本规格只交付最小正确切片：**main 会话常驻注册表 + 第二窗口只读 lease 的协议与路由 + owner Host
转发 + 订阅生命周期/清理**。完整 daemon 常驻、跨窗口写接管与断线自动恢复不在本切片内，见 §9。

## 1. 问题与目标

现状：每个桌面窗口各自持有一个 window-scoped Host 与其启动的 CLI；v4 会话帧只在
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
- `writeOwner.leaseId` 仅标识 owner 身份；本切片**不实现**跨 Host 写接管/lease 转移。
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

错误码：`sessionResidentReadonly`（只读订阅写请求被拒）、
`sessionResidentOwnerUnavailable`、`sessionResidentWorkspaceMismatch`、
`sessionResidentHostUnavailable`、`sessionResidentLeaseNotOwned`。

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

## 5. 只读边界（不发送输入、不审批、不写设置）

Host B 的 agent service 包装器（`sessionResidentAgentService.ts`）只对本地桌面 attachment
生效，并对已处于只读 lease 的会话：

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
| `packages/desktop/src/host/sessionResidentBridge.ts` | Host 侧桥：只读 acquire-release-resync-read / 帧与不可用事件 / 订阅映射 |
| `packages/desktop/src/host/sessionResidentOwnerBridge.ts` | owner 角色：内部可信 base 订阅、帧过滤转发、owner 只读查询、不可用上报 |
| `packages/desktop/src/host/sessionResidentHostUtils.ts` | Host 侧共享纯函数/错误构造/可信 carrier 工具 |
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
- **跨窗口写接管 / lease 转移**：不实现只读→写升级、owner 迁移或显式 take-over；写 owner
  仅由首次 acquire 建立。
- **完整读面覆盖**：只读白名单覆盖会话展示所需的主要只读查询；`onDynamicContextCompositionChanged`
  等 live 通知（非投影帧）不在转发范围。
- **只读订阅的流控/背压透传**：不向 owner Host 转发 saturation/closed 流控。
- **跨窗口设置/审批/终端/附件上传**：仍完全留在 owner 窗口；第二窗口只读视图不能代写。
- **远程 workspace 会话**：本切片只处理本地 window-scoped Host 的本地会话；远程/手机
  replayable attachment 不接入该注册表。
- **持久化/多窗口恢复**：注册表不落盘；应用重启后重新 first-wins。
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
| `packages/desktop/src/host/sessionResidentBridge.ts` | 显式 re-acquire 为 owner 时清理旧 readonly 映射与 unavailable 缓存 |
| `packages/desktop/test/sessionResidentAttach.test.ts` | 定向回归：显式重开、保留/重绑/无状态复制、无 lease 不保留、idle 回收、pending 收口 |

验收场景（已加入定向测试，10/10 通过）：

1. owner 退出后不自动转移写；显式重新 subscribe 后 Host B 获得 owner，写/读/lifecycle 走本地，
   旧 readonly 映射与 unavailable 缓存被清理。
2. owner 窗口关闭且存在只读 lease：`detachHostWindowIfRetained` 保留 Host，帧继续路由；
   `rebindHostWindow` 更新 `ownerWindowId`/lease 路由，record 数不增加；重绑后 Host exit 正常注销。
3. 无只读 lease 不保留；最后一个只读 lease 释放触发 `onRetainedHostIdle`。
4. owner unavailable 时 pending acquire/read/resync/release 全部明确收口并下发 unavailable。

### 10.5 本切片未完成项

- **完整 daemon 化**：保留 Host 仅在有只读 lease 时存活；没有后台无消费者常驻、跨应用重启
  恢复或窗口全部关闭后的后台 Session Server。
- **保留 Host 的完整窗口级服务重绑**：仅重绑数据库启动 relay、导航与 agent attachment；
  浏览器/插件沙箱/终端/设置等窗口级能力在旧窗口销毁后不承诺跨窗口接管（业务会话读取仍可用）。
- **远程 workspace 会话**：保留/重绑只覆盖本地 owner 会话；窗口关闭仍按既有逻辑释放该窗口
  的远程 workspace 会话。
- **跨窗口写接管**：不把写 owner 转给只读订阅者；新窗口获得写能力的前提是显式 attach 回同一
  owner Host，或旧 owner 退出后用户显式重新 subscribe 触发 first-wins。
- **自动重连/重放与完整流控**：订阅不可用仍需用户显式重开；只读流控/背压透传仍未实现。

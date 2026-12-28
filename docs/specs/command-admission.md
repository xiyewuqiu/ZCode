# V4 命令准入与唯一执行入口（C5）

> 状态：已接入源码入口，待按仓库 Verify 工作流验收。
> 本规格是 V4 命令准入的唯一细化规则来源；Source 写权的连接生命周期见[Source 会话写归属](./source-session-write-ownership.md)。两份规格不复制彼此的状态表。

## 1. 范围与不变量

C5 约束所有会改变会话、执行、交互、队列、设置或删除事实的 V4 命令。唯一外部路径是：

```text
可信 connection scope / 内部注入 Agent
  → Source 或 Desktop resident 写权
  → Host/worktree/Worker 当前代检查
  → Agent `sendConversationCommandV4`
  → CLI `CommandInbox`
  → Runtime 内部执行 queue
  → 持久事实、ACK 与 owner 结算
```

以下不变量必须同时成立：

- CLI `CommandInbox` 是唯一的 accepted-command authority，负责 schema 解析、命令身份、in-flight/live/settled、FIFO gate、持久命令事实查询、stale/noop/reject 裁决和 ACK 回放。
- `AgentRuntime` 的 `RuntimeCommandQueue` 只承接已经进入 CLI admission 的 runtime 执行项。它不是服务层 accepted queue，也不能被 Source、Task、Bot、Extension、App Control 或 Host 复制一份。
- 服务层只做目标固定、授权、当前 Worker/route 复核和 ACK 结构核对；服务层不制造 `accepted`，不按本地 `busy` 决定命令是否已经接受。
- 会话事实、执行事实、输入顺序、终态和幂等归 CLI/runtime；Host 的 task index、workspace 广播和 UI projection 都是派生事实。
- 关闭、换代和断线先封新写，再结算已经交给 Agent 的原调用；旧代回执不能清理、复活或改写后继代。
- 不新增第二个执行队列、accepted-command 表、session/member 表、服务本地 busy 真相或历史 ACK 授权缓存。

## 2. 状态所有者与源码映射

| 状态/责任 | 唯一所有者 | 规则 |
| --- | --- | --- |
| 命令 accepted、在途、终态、FIFO gate、持久命令回执 | CLI `CommandInbox`：`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/inbox.ts` | 以原命令键 admission；在 gateway 执行并 settle 前保持 gate；重复请求只回放原裁决。 |
| Runtime 执行 FIFO、取消代、前台 promotion lease | `apps/zcode-cli/packages/core/src/runtime/methods/queue/**` 与 `runtime/command-queue.ts` | 只执行已准入的 runtime command；promotion 消费原 QueueItem，不重新向 Inbox 入队。实际不存在 `runtime/queue/**`，不得创建同义目录。 |
| 服务目标固定、派生识别、ACK 核对、未知结果对账 | `packages/services/src/zcode-agent/sessionWriteAdmission.ts` | 无状态门面；复用注入的 Agent，不持有 accepted、session 或成员事实。 |
| Source connection owner/lease | [`sourceSessionWrites.ts`](../../packages/services/src/zcode-agent/sourceSessionWrites.ts) | 同一原始 Agent 按 `[workspaceIdentity?.trim() \|\| workspacePath, sessionId]` 竞争写权，首写同步占位。实际 cwd 和 `remoteSessionId` 随原路由核验与转发，不因 worktree 或连接句柄变化另开写权；结算见 [Source 写归属](./source-session-write-ownership.md)。 |
| 无 ID 创建的一次性授权 | `packages/services/src/zcode-agent/sessionCreationAdmission.ts` | ALS scope 只允许原始调用消费一次；调用结束、关闭或换代立即失效。 |
| Child 反向绑定 nonce | `packages/services/src/zcode-agent/sessionChildBinding.ts` 与 `zcodeAgentService.ts` | 绑定物理 `ZCodeProtocolClient`、父 session、commandId、kind 和 nonce；只认同一次真实 `session/bindChild`。 |
| Host/Worker/route/worktree 当前代 | `packages/services/src/zcode-agent/zcodeAgentService.ts`；Desktop resident 另由 `packages/desktop/src/host/sessionResidentAgentService.ts` 裁决 | 在每个异步边界前后复核原 Worker、route、runtime epoch 和 owner；旧代不能投递或清理新代。 |
| Task index、workspace 广播、UI projection | `zcodeTaskIndexSyncer`、Task/Session adapter 及 UI | 只镜像 CLI/Agent 的持久事实；不能反过来裁决命令是否 accepted。 |

服务层不另建 `packages/services/src/session/command-admission/**`：该目录当前不存在，且新建同义门面会形成第二条写入口。现有 `zcode-agent/sessionWriteAdmission.ts` 是实际服务写门。

## 3. 唯一入口与旁路边界

`zcodeAgentService` 安装的 `service.sendConversationCommandV4` 是外部 V4 命令的统一包装入口。它在调用真实 Agent client 前完成：

1. 消费本次 `sessionCreationAdmission` / `sessionChildBinding` 授权；
2. 固定 stop 的 `expectedForegroundExecutionId`，拒绝缺号或异步期间新出现的执行；
3. 校验 create、普通 session、派生命令的目标和 payload；
4. 固定原始 client、session route 和 Worker；
5. 通过 Host/worktree gate 后再次核对原 Worker/route；
6. 调用真实 client 的 V4 command request；
7. 校验 ACK 的 commandId、类型、sessionId、child binding 和当前 Worker；
8. 按命令类型结算 route、owner、child nonce 和删除后的路由。

以下调用点都必须使用注入的 `IZCodeAgentService` 或已有 `sendSessionCommand`，最终进入上述包装入口；它们不是第二个 admission：

- `packages/services/src/extensions/sessionControls.ts`：`resolveInteraction`、`setPermissionMode`。
- `packages/services/src/app-control/execution.ts`：App Control 的 command 端口。
- `packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts`：task index 的 rename/delete 事实同步。
- `packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts`：Task/Bot 通过 `sendSessionCommand` 统一固定目标、核对 ACK，并只对未知的 `sendText` 做原键查询。
- `packages/services/src/zcode-agent/sourceSessionWrites.ts`：保留 Source lease、创建和 child 的授权职责，最终仍调用同一个 `base.sendConversationCommandV4`。
- `packages/desktop/src/host/sessionResidentAgentService.ts`：保留 Desktop resident owner gate，最终仍落到 Agent 的统一 V4 入口。

不得把这些入口改成服务本地 queue、按 session 的成员表、历史 ACK 恢复授权或通过 `setTimeout` 等待 busy 消失。

## 4. 命令身份、幂等与 ACK

### 4.1 命令键

- `createSession` 的 wire key 始终是 `(null, commandId)`，包括显式指定 ID 的创建。真实 `payload.sessionId` 用于首写租约、封写检查和会话 FIFO，不改变创建查账键。普通命令按原 workspace route 下的 `(sessionId, commandId)` 查账。
- `requestIdentity` 由命令类型和规范化 payload 计算，用来判断同 commandId 是否为同一意图；`source.title`、Host 派生字段、`issuedAt`、CAS 水位和 `requestAuth` 不得把同一业务请求变成不同意图。
- 同一 `(sessionId, commandId)` 的相同意图只能复用原 in-flight/settled 结果。相同 commandId 但意图不同必须返回 command conflict，不得执行新正文。
- `commandId`、`clientId`、sessionId、workspace identity、真实 workspace path、remoteSessionId 和命令类型在服务异步准备前固定。服务不能 trim、替换、猜测或从另一个连接借用这些值。

### 4.2 ACK 规则

- `accepted` 表示本次命令已进入 CLI 的唯一 admission；服务不得在命令尚未到达 Inbox 时伪造该状态。
- `duplicate` 只回放同一命令的历史裁决；不能通过历史 duplicate 建立新 owner、child route、创建结果或删除后清理新代。
- `noop`、`stale`、`rejected`、`failed` 维持 CLI 的 reasonCode 和结果，不改成成功。
- child 派生 ACK 必须与原 commandId、派生类型、真实非父 childSessionId 和本次 binding 相符。普通 edit、数组 payload、相似字符串或外部伪造 nonce 不得接受 child。
- 选择侧聊的 `editUserQuery` 仍保留 edit 信封、行目标、CAS 和命令键。只有精确的非数组对象字段 `replacementKind === "createSelectionSideSession"` 才有派生资格；CLI 返回父 `editUserQuery / blocked / 原父 sessionId` 时，不登记 child。

## 5. 重试、未知结果与 CAS

```text
已投递 + 明确 ACK       → 使用原 ACK 结算，不重投
已投递 + 结果未知       → 只按原 workspace/session/commandId 查询一次
查询 unknown / 错键     → 保持 unknown 或抛原传输错误，不重投
未进入传输 / 失权拒绝   → 直接失败，不查询历史 ACK，不重投
Host CAS 明确 stale     → 仅当 ACK commandId/type 匹配时，用 revisionAtDecision
                         生成新的 commandId 做有界重试
```

- `sendSessionCommand` 只允许已进入命令传输且结果未知的 `sendText` 使用 `queryCommandResult`；查询必须命中原 workspace、session 和 commandId。
- 查询失败、返回 `unknown`、返回其他 commandId、跨 workspace/session 或遇到连接/owner/stale-run 错误时，不能把结果当作未执行，也不能带新正文或新 owner 重投。
- `resolveInteraction`、控制命令、删除、创建和派生不套用 `sendText` 的未知结果重投规则；它们按各自业务回执、持久事实或上层 unknown 语义收口。
- Host 配置 CAS 只允许对明确的、命令号匹配的 stale ACK 读取 `revisionAtDecision`，并在有限次数内使用新 commandId；失权、丢包、错回执、普通 rejection 和未知结果不能触发 CAS 重试。

## 6. owner/lease、创建与 child

### 6.1 Source 与 resident owner

```text
固定 workspace/session/remoteSessionId
  → 同 Agent 的 Source lease first-wins 或 Desktop resident grant
  → 在途计数 + runtime epoch 快照
  → Agent/Worker 投递
  → accepted 才提交 owner；失败/非 accepted/owner abort 释放本次占位
```

- 不同连接在同一 owner 已有活动写时只能读，不能排队等待或越过 owner 投递。
- 同一 owner 可复用连接级写租约，但不能复用另一个调用的 ALS/child 回调。
- owner 开始关闭、连接撤销、Worker 换代或 runtime epoch 改变时，立即拒绝新写；已交给 Agent 的调用只结算原调用，迟到回执不得复活 owner、释放后继 owner 或再次发送。
- 父 lease 关闭/删除前同步封住仍绑定的 child 子树；关闭失败保留原树，成功只摘原代及其真实绑定子树。独立取得的新 child 不受旧父代迟到回执影响。

### 6.2 无 ID 创建

```text
原调用创建授权
  → Agent 预留真实 sessionId
  → 校验 workspace、cwd、remoteSessionId、client、commandId、Worker/epoch
  → 消费一次 beginWrite
  → 投递 createSession
  → ACK sessionId 与预留 ID 相同
  → settle 原调用；后续命令使用该真实 ID
```

- ALS 创建回调只能被发起调用消费一次；第二次消费、异步后代复用、错工作区、换代、route 不一致、结果缺失或 sessionId 不一致都拒绝。
- 显式 sessionId 创建不使用无 ID 预留回调；真实 ID 只进 `payload.sessionId`，创建信封保持 `sessionId: null`。
- 不从历史 ACK 猜测 owner 或重新建立创建路由；ACK 丢失只能按原键对账，不能预测或生成另一个 ID。

### 6.3 fork 与 selection side-chat

```text
父命令通过原写门
  → 同物理 client 登记 (parent, commandId, kind, nonce)
  → CLI session/bindChild 反向请求
  → 校验 client、父 route、commandId、kind、当前 Worker、单 child
  → 一次性 bind 回调确认真实 child
  → CLI 返回原命令 ACK
  → 核对真实 child ACK
  → finally 撤销 nonce；已物化关系保留到原父调用结算
```

- childSessionId 不能等于 parentSessionId；第二个不同 child、换 client、换父代、错 kind、旧 nonce、未确认 binding 或缺少 CLI capability 都拒绝。
- 历史 duplicate 没有本次反向绑定时只回放结果，不补登记、不续写、不恢复 child route。
- binding 已真实确认但父 ACK 丢失时保留父子关系，不把该事实改写成命令成功；原父调用仍按 unknown/失败语义结算。

## 7. stale-run 与事件顺序

每一个可能跨 `await` 的阶段都必须绑定并复核同一代：

- workspace identity key、规范化真实 path、remoteSessionId；
- Source owner/AbortSignal、Desktop resident grant；
- 原始 `ZCodeProtocolClient`、Worker generation、session route；
- runtime epoch、parent route、child binding nonce；
- 原 commandId、command type、sessionId 和 CAS 水位。

固定顺序如下：

```text
外部可信 scope / 内部调用
  → 固定命令身份与目标
  → Source lease 或 Desktop resident gate
  → create/child 一次性授权消费
  → Host/worktree gate
  → 当前 Agent Worker/client/route 复核
  → CLI CommandInbox 查账、gate 与 admission
  → RuntimeCommandQueue 执行已准入项
  → 持久事实与 ACK
  → 以原代复核后 settle owner/route/nonce
```

禁止以下替代关系：

- 不能用 RuntimeCommandQueue 的 busy 判断代替 CommandInbox admission。
- 不能用 Host task index 行是否存在代替 CLI session 事实。
- 不能用历史 ACK、同名 session、同字符串 clientId 或 timeout 代替当前 owner/lease/binding。
- 不能让旧 Worker、旧 runtime、旧 connection 或旧 command 的迟到结果清理新代状态。

## 8. 验收场景

1. **同 owner 竞争**：同 Agent 的两个 Source connection 同时首写，同步 first-wins；失败首写不持权，A 关闭/删除后 B 才可写；不同 Agent 实例互不影响。
2. **单入口**：Extension、App Control、Task Index、Task/Bot、Source 和 Desktop 都从注入 Agent 的 `sendConversationCommandV4` 或 `sendSessionCommand` 进入同一 `admitSessionCommand`，CLI 只出现一条 admission 事实。
3. **幂等冲突**：同键同意图并发只产生一个 accepted；原键改正文、类型或 client 返回 conflict。不同 session 的同号命令按各自键隔离，不得挪用原回执或跨工作区借权。
4. **未知结果**：已投递的 `sendText` 丢 ACK 后只按原三元组查询一次；查询 unknown、错 commandId 或跨 route 时保持 unknown/原错误，不重投。
5. **创建一次性授权**：无 ID 创建预留、重复回调、异步后代调用、换代、断线、错 ID ACK 均不能留下新 owner 或新 route；正常创建只投递一次。
6. **child 绑定**：fork 和精确 selection side-chat 只允许同物理 client 的一次 nonce 反向绑定；换 client、换父代、第二 child、伪造 nonce、未确认 binding 和历史 duplicate 都不能登记 child。
7. **blocked edit**：回滚被阻止时只返回原父 `editUserQuery / blocked`，不创建、不绑定、不登记侧聊路由；普通 edit 和数组/相似 payload 同样不能触发派生。
8. **stale-run**：worktree gate、Worker 重启、runtime epoch 变化、连接关闭和父路由替换期间的旧命令不得投递；迟到 ACK 不清理后继 route。
   - 服务端复现：在已有只读 Worker 上挂起模型就绪，先关闭并重开同号父会话或替换 Worker，再释放等待；原命令不得进入 `V4_METHODS.command`。冷启动原先没有 Worker 时仍可首次建路。Source 在闸门或模型准备期间断开、换代也必须在实际投递前拒绝；已投递的命令仍按原调用结算，不重发。
   - 绑定复现：首次 `session/bindChild` 已确认，父 ACK 尚未到达时，同 Worker 以相同路径和 ID 重建父路由；重复同一 nonce 和 child 的反向请求不得回成功、不得再调 Host。同代重入仍共享首次结果。
   - 桌面复现：删除 A 成功后同 ID 重新取得 B 的写代，重放原删除命令得到 `duplicate`；写权结算只解除本次封写，不向 Hub 发送 `session-deleted`，B 的 owner 及其派生写权不撤销。仅本次 `accepted` 可按原树结算删除。此约束不保证观察流不变，ACK 前已按原释放流程卸载的空闲子投影仍可失效。
9. **CAS 边界**：只有匹配 commandId 的 stale ACK 使用 `revisionAtDecision` 做有限 CAS 重试；未知结果、失权或错 ACK 不重试。
10. **不建第二事实源**：服务 busy、task index、projection、RuntimeCommandQueue 和历史 ACK 均不能单独报告 accepted、授权写入或 session 终态。
11. **旧 RPC 屏障**：旧写、resume、stop、close 和后台取消按旧 schema 的同一规范化 sessionId 登记请求、检查交接与删除。带首尾空白的旧 stop/close 在等待期间换代，不停止或关闭后继实例。V4 opaque ID 不作此转换。
   - 旧写是会产生 accepted/执行事实的命令，必须通过 `handleLegacyCommand` 复用原 `CommandInbox` gate、in-flight 和 settled；不得另建旧 RPC 队列。
   - `resume`、`stop`、`close` 和后台取消是生命周期/运行时控制，不伪造 V4 accepted，不排到待解除的普通写后面，也不把控制请求塞进普通写的 Inbox gate。它们先由 server 固定规范化目标并登记同一请求/交接屏障，再分别交给生命周期 owner 或当前 runtime owner：resume 由生命周期 owner 负责激活与恢复；stop 使用收包时捕获的前台执行目标，只解除该原代；close 由生命周期 owner 先封新准入、再按原代收尾并排空投影；后台取消只调用原 record 的后台任务 owner。
   - 控制请求可以等待 owner 的安全收尾结果，但不能等待普通写先完成后才取得控制权；收尾期间的新普通写由生命周期/Inbox stopping guard 拒绝，旧控制回执也不得清理或复活后继代。上述差异是优先级屏障，不是第二个 accepted authority、队列或状态表。
   - 组合验收（2026-12-28）：带空白的热 `resume` 在删除预检期间遇原实例消失或替换，返回 conflict，不得转为冷恢复；`resume` 到达时若已 stopping，即使登记表已摘除、预检结束时关闭已完成，也不能激活。正常冷请求仍可共用生命周期的首次激活。快照读取结束时复核本次激活的 record、READY 和连接，失效只拒绝旧响应，不拆当前实例。
   - 排空顺序：旧写已占 Inbox → 同会话 `close` 直接封写并关闭原执行 → 投影释放、原执行收尾及 Inbox 排空 → 归还原预留 → 原连接且无后继才回 `closed:true`。排空异常不得签成功或提前归还预留；中途换接仍完成原清理，但旧请求只回 `closed:false`。旧写或后台取消的异步结果不能向已关闭或同号替换的实例广播 `state.updated`。
12. **阻止编辑与未决输入**：普通 edit 已落父输入后回滚被阻止，handler 取消原输入，gateway 只解该输入的 live pin，保留父 `blocked` 回执，不重复取消；改发侧聊被阻止时不碰父账本。非空准入回执必须匹配原命令、队列项、客户端和准入序号；错配或执行端明确 `fault.command.outcomeUnknown` 时不得代为取消或重投。网关关闭或会话封写后迟到的 pending 不重建投影。
   - 侧聊（含 edit 改发）复现：Inbox 给父命令分配序号 N → child 持久创建 → 替代 Host 只将 `intent.order.admissionSeq` 改为 N + 1。handler 在确认首输入前以原 `admission.admissionSeq` 严格比对；错序只回已提交的 child（`accepted` + `fault.command.outcomeUnknown`，不含 `input`），不启动、不取消。原键查账与重试只复用这次裁决，不能再落账。N 相等才继续复核原父、子实例并投递 Core。
   - 迟到投影复现：延迟持久输入返回 → 分别封写目标会话或关闭网关 → 送达 `admitPendingInput`。原先没有 publisher 的目标不得新增 publisher 或原始序列状态；同一未关闭网关的其他未封写会话仍能正常发布。

## 9. 实现入口索引

- CLI 协议屏障与执行交接：`apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server.ts`、`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts`

- CLI admission：`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/inbox.ts`
- CLI compatibility barrel：`apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/command-inbox.ts`
- Runtime queue：`apps/zcode-cli/packages/core/src/runtime/command-queue.ts`、`apps/zcode-cli/packages/core/src/runtime/methods/queue/**`
- Service write facade：`packages/services/src/zcode-agent/sessionWriteAdmission.ts`
- Source lease：`packages/services/src/zcode-agent/sourceSessionWrites.ts`
- Creation ALS：`packages/services/src/zcode-agent/sessionCreationAdmission.ts`
- Child binding：`packages/services/src/zcode-agent/sessionChildBinding.ts`、`packages/services/src/zcode-agent/zcodeAgentService.ts`
- Host command/ACK helper：`packages/services/src/zcode-agent/zcodeV4HostCommand.ts`
- Desktop resident gate：`packages/desktop/src/host/sessionResidentAgentService.ts`
- Source boundary and broader ownership rules：[Source 会话写归属](./source-session-write-ownership.md)

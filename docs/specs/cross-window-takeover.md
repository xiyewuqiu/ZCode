# C10：跨窗口会话写接管与状态提示规范

> 状态：实现合同（2026-12-27）
>
> 范围：本机 Desktop 的同一会话在多个窗口之间的只读观察、显式写接管、窗口重挂、远程连接换代和后台执行提示。
>
> 本规范不扩展共享协议，不把 Main 变成会话业务状态 owner；它约束现有 `SessionResidentHub`、Host bridge、`TaskRealtimeBus`、窗口 attachment/remote transport registry 的边界和事件顺序。

## 1. 产品规则

1. 首个有效 acquire 的本机 Host 获得会话写归属；后续窗口只能以只读方式观察。
2. 只读窗口不会自动升级。窗口关闭、owner Host 摘窗、重连完成或后台任务结束，都不能直接给观察窗口写权限。
3. 写接管只能由用户在当前窗口显式触发。接管不是强制夺权：当前 owner 仍活跃、正在执行、正在排空或无法确认时，接管失败并保留原只读视图。
4. 接管成功后，当前窗口仍须重新建立本地订阅并收到同代首个真实快照/帧，才能开放输入、停止、编辑、审批等写入口；不得重发旧输入。
5. 远程 workspace、手机/回放端、独立 Web、只读详情和依附父会话的 child session 不提供本机写接管入口。
6. 远程断线只表示当前消息可能不是最新，不表示任务已停止。重连只建立新 transport/connection generation 并从新首帧恢复，不回放旧写命令。
7. 后台任务由真实执行端和 `TaskRealtimeBus` 的 run lease 判定。窗口关闭、父轮结束、镜像收到终态或连接日志成功，都不能替代后台任务完成事实。

普通用户只看到“只读”“正在重连”“原窗口仍在执行”“接管失败，请稍后再试”“消息可能不是最新，请重新连接”等业务文案；不得要求用户理解 Host、Runtime、Lease、writeOwner 或内部错误码。

## 2. 状态所有者与禁止事项

```text
SessionResidentHub.sessions
  └─ 唯一的本机会话归属裁决：ownerHost、writeOwner、readonly lease、takeover pending
TaskRealtimeBus
  └─ 唯一的任务运行租约、stream mirror、stale-run 与 owner command 路由裁决
Host session-resident bridge
  └─ 当前 attachment 的请求关联、只读 lease 映射、owner 本地封写和重订阅适配
WindowHostAttachmentRegistry
  └─ trusted port、attachment generation、端口清理与 stale attachment 拒绝
WindowRemoteConnectionRegistry / desktopRemoteSessions
  └─ remote transport、logical session generation、workspace route 与重连生命周期
Renderer / ProjectionStore
  └─ 已收到的展示投影和用户提示，不得推断写 owner、运行完成或接管成功
```

- Main 只保存归属元数据、物理投递地址和请求关联；不得保存消息 projection、会话 rows、任务队列、流式帧或第二份业务状态表。
- 不得在 resident hub 里新建运行租约；不得在 attachment/remote registry 里复制 session authority；不得通过窗口可见性、PID、超时或旧 snapshot 猜测 owner/idle/run 完成。
- `workspaceIdentity?.trim() || workspacePath` 是去重/路由身份；远程链路必须继续携带 `workspaceIdentity` 和 `remoteSessionId`，不得按路径猜连接。

## 3. 写归属、只读 lease 与接管边界

### 3.1 首次 acquire

- Hub 按 `sessionId + workspaceKey` 校验目标；活跃写代还须命中 owner 当初绑定的物理 workspace path/identity。
- 首个 owner grant 通过 `writeOwner.leaseId` 标识唯一写代。ACK 未成功发布前，记录不能被当成已发布 owner；回投失败不得复活旧代。
- 其他 Host 的非 `writeOnly` acquire 建立只读 lease。只读 lease 绑定：subscriber Host、owner Host、owner `writeLeaseId`、订阅请求和 owner base subscription。
- `writeOnly` 请求不会降级为只读；当前只读 lease 也不能隐式变成写 owner。

### 3.2 只读 lease 生命周期

```text
subscriber acquire
  → Hub 校验当前 writeOwner
  → owner Host 建立独立 base subscription
  → owner subscribe ACK
  → Hub 原子标记 readonly lease active 并回 AcquireResult

subscriber release / attachment close
  → Hub 先摘 lease 与 pending read/resync
  → owner Host 退订原 base subscription
  → 退订 ACK 或 owner exit 后结算 ReleaseResult

owner lease 变化 / owner unavailable / takeover
  → 先摘旧 lease 与 pending
  → subscriber 收 readonly-unavailable 或明确请求错误
  → 迟到帧、ACK、resync/read 回包按旧 lease/writeLease 丢弃
```

只读 lease 不是会话 projection，也不跨进程重启持久化。失联缓存只用于告知当前观察端不可用，不能作为新 owner 事实；显式重新 acquire/重订阅后仍要重新经过 Hub 裁决。

### 3.3 takeover 安全条件

1. requester 必须是当前仍绑定的本机窗口 Host，workspace 必须匹配，不能是 child session，不能已有同会话 takeover pending。
2. `recoverable` 或 owner Host 已无 live instance 时，可以直接按 first-wins 原子建立新写代；不自动升级其它只读 lease。
3. owner Host 仍 live 但窗口已 detach 时，Hub 向旧 owner 发 `owner-takeover-request`。旧 owner 必须封住整棵 parent/child tree，释放运行、队列、审批、退订和在途工作后明确回 `ok`。
4. owner 活跃、后台 run lease 存在、child tree 忙、正在 changing window/cancelling probe、或任何检查无法确认时，拒绝 takeover，原 owner 和只读 lease 保持不变。
5. requester 在握手期间退出时，不能把旧 owner 恢复成可写，也不能留下半撤销记录；owner 回 `ok` 后按统一清理路径删除本次会话树并通知观察者。

## 4. 事件顺序与 stale 防护

### 4.1 detached owner 接管成功

```text
窗口 B 点击“接管会话”
  → B bridge 发送 takeover（当前 workspace/attachment）
  → Hub 校验 requester、workspace、run lease、pending subscription/unsubscribe 和 owner tree
  → Hub 登记 pending takeover；旧 owner A 仍是唯一写 owner
  → A 封写整棵 owner tree，释放真实 runtime/订阅并确认 idle
  → A 回 owner-takeover-result(ok)
  → Hub 原子摘除旧 owner tree、只读 lease、pending read/resync/subscribe
  → Hub 创建新的 writeOwner/lease，写入 registry，仅向 B 回 takeover-result(owner)
  → B 清理旧只读映射，重新 subscribe(forceSnapshot/resetLifecycle)
  → 新 ACK + 首帧 + 同代 access 校验全部成立后，B 才开放写入口
```

任何步骤失败都不得先换 owner 再补救。旧 owner 的写命令、设置、审批、附件、读写回包和帧必须同时命中旧 `writeLeaseId`/Host/generation 校验；迟到消息直接丢弃或返回 owner unavailable。新 owner grant 投递失败只能进入 recoverable，不能复活旧写代。

### 4.2 Host/窗口退出与重挂

- 窗口关闭先撤当前 attachment 和 subscriber lease；如果仍有 owner session、后台工作、执行路由或在途请求，Hub 只摘 window binding，保留同一 Host 和 writeOwner。
- `ownerWindowDetached=true` 只表示窗口地址消失，不表示写权转移。新窗口只能显式 rebind 同一 Host；rebind 只更新 windowId/generation 和路由元数据，不创建第二 Host、第二 Runtime 或第二 lease。
- 真正 Host exit 先摘旧 Host route、TaskRealtime run lease、pending delivery 和 resident routes，再通知 subscriber；同号后继 Host 不得消费旧回包。
- 已提交回收屏障的 Host 在真实 exit 前拒绝新请求；idle 证明失效后必须重新取证，不能靠超时复活或回收。

### 4.3 后台收尾、重挂与迟到空闲回执（本机 Desktop）

```text
B 父轮 idle，后台 Bash 未结束 → B 关窗，只摘窗，原执行者继续
  → 原工作终态、通知轮收尾，路由排空 → Main 探测 P，Host 封写并回复 idle(P)
  → 扣住真实回执，重开 B′ → 撤销 P，同一 Host 和写租约换绑到 B′
  → B′ 在原写代恢复输入，A 只读打开，B′ 再关窗 → A 显式接管，旧树释放，A 新写代重订阅
  → 旧 Host 的最后路由结算 → 重新探测 Q ≠ P → 暂扣 idle(Q)
  → 先交回 idle(P)，不得 Dispose 或改变 A 写权 → 交回同代 idle(Q) → 一次 Dispose → 真实 exit
```

- `TaskRealtimeBus` 只按原物理 Host、工作区、task、run 和 trace 释放对应执行租约；镜像、父轮 idle、窗口数与活动计数不能给 Host 签发空闲证明。仍有实际后台工作、通知或回写时，原执行端不能确认空闲。
- Main 仅接受当前保留记录、原 child、当前未撤销 `requestId` 上的空闲回执；提交回收前重验总线在途工作和 Hub 路由。重挂消耗保留记录，不消耗写权。迟到的 P 既不能绕过窗口重挂，也不能代替再摘窗后的 Q。普通关窗、换绑、接管均不重投旧命令。
- 本机后台完成、取消、失败必须由执行端结算，取消请求本身不是终态。Cron 按原订阅及输入号结算，结果与未读回写仍计入 Host 工作。仅有镜像的 run 按原件 `task_complete` / `task_error` 或显式 `TaskRunLeaseRelease` 摘租约、清计时器并刷末批；晚到或重复释放不碰后继。退出只宣告路由失联。上述路径均不得直接触发 Dispose。
- 接管查树时若无法读取任一 run 归属，只向原窗口代拒绝本次请求，保留原写代和观察流；下次显式请求重新查证。封树后若末次退订期间仍有新的退订，须继续等原树上的实际结算，不能在排空中途宣告交接或提前解封。

### 4.4 远程连接换代

```text
旧 remote connection/session generation 断线
  → 旧 route、attachment、pending bind 和 provider delivery 立即按对象失效
  → registry 建立同一 Source 的新 generation
  → workspace runtime/服务准备成功且仍是当前 epoch
  → 原子替换 logical session 与 route
  → 新 attachment ACK 后通知“远程 workspace 已自动重连”
```

旧 generation 的 close、ready、bind、同步回执或 renderer ACK 不得撤掉新 generation。换代失败显示“远程连接暂时不可用，请重新连接”，不把失败解释成任务停止，也不把旧 sessionId 当成新连接的可写凭证。

```text
已发布 A → 可恢复断连（仅重连遮罩）→ 候选 B → 未发布又换 C
  → 按 sessionId + attachmentId 撤销已投递的失效候选，不等迟到 ACK
  → C 的当前端口 ACK → 仅发布 A → C；同代 reload 只认最后一只端口
  → 或逻辑换代失败 / 候选交付失败 / 原 Host 退出 → 向仍在的原窗口通知 A 断连
  → Renderer 清失效连接、解除重连遮罩，保留最后的任务投影，允许手动重连
```

自动恢复进度、预算和结构化原因沿用连接协议；无错误的主动关闭不构造失败。候选失败不得把底层异常原文当用户结论。手机独占、已显式释放、窗口退出、应用关闭或窗口已由后继 Host 接管时，不向桌面补投失联；共享 scope 的桌面交付失败不释放手机。连接事件不发布任何任务终态、停止或命令重试。

## 5. 用户提示合同

| 内部事实 | 用户可见提示 | 允许的动作 |
| --- | --- | --- |
| 当前是有效只读 lease | “此窗口只能查看会话和新消息” | “接管会话”（仅合格本机窗口）或“重新连接” |
| takeover pending | “正在请求接管…” | 禁用重复点击，保留只读流 |
| 上次接管被判忙（`ownerBusy`） | “上次接管时任务尚未结束，此窗口仍为只读。任务结束后可重试。” | [刷新权限](../../packages/ui/src/hooks/useZCodeAgentService.ts)时清除旧忙提示；即使仍为只读也保留重试入口，不自动升级 |
| takeover 明确拒绝 | “当前无法接管，请稍后再试” | 保留原只读订阅和尾帧 |
| owner/transport 失联 | “消息可能不是最新，请重新连接” | 仅显式重订阅/force snapshot |
| detached owner takeover 成功但尚未首帧 | “已接管，正在恢复会话…” | 禁止写入口直到同代 ACK + 首帧 |
| 当前 projection 有真实 running 后台项 | “后台任务仍在执行” | 只显示当前真实 projection 支持的取消/查看动作 |
| 只有旧 snapshot 的 running 项 | 不显示“仍在执行”；显示“状态正在同步” | 等待新快照或重新连接 |

错误码只供 bridge/UI 做稳定分支，不能直接显示给用户。失败、结果不明和旧代回调都不得重发用户输入、重复启动任务或把最后一帧伪造成完成。

## 6. 验收场景

1. 两个本机窗口打开同一会话：一个 owner，一个只读；只读端可以看历史和实时帧，但没有写入口，不能通过重连自动升权。
2. owner 活跃或 `TaskRealtimeBus` 有匹配 run lease 时点击接管：明确拒绝，原只读流保持，下一次查询重新取证。
3. owner 窗口关闭但 Host 保留：显式接管必须等待 owner 封写/整棵 child tree 释放；成功后只产生一个新 write lease，旧写请求全部失效。
4. 接管握手中 requester 或 owner 退出：pending 请求明确结束，不留半撤销 owner，不把同号后继回包交给旧请求。
5. detached Host rebind 到新窗口：Host、Runtime、write lease 和会话 authority 不变，只更新窗口 generation；目标占用或绑定失败不消费原保留记录。
6. 远程连接重连换代：旧 close/ready/bind/attachment 回调不能撤掉新代；新代失败只显示重连提示，不伪造停止。
7. 后台 run 在窗口关闭后继续：任务路由命中原 Host/中央 run lease，不能因无窗口另起执行者；只有真实终态结算后才可回收。
   - SAC06/07 × SRA02 定向复现（候选源码，未运行）：`packages/desktop/test/e2e/conversation-session/runtime/manual-review/pending/conversation-session-c10-retained-host.test.ts`。单独回放，显式指定既有 `fixtures/upstream/common.json` 与 `fixtures/upstream/conversation-session/conversation-session-background-bash-output.json`，复用 BGV01 的 `EXPLICIT` writer。在另一真实窗口 A 留在草稿时，按 §4.3 依次核对原文件关窗后追加、完成通知一次、P 的撤销和迟到投递、换绑前后写代、A 接管前后权限、Q 与进程退出。只覆盖后台 Bash 正常完成，不以此证明取消、故障、Cron 或所有终态。
   - 逐路复现 §4.3：分别让后台 Bash 正常退出、非零退出、运行中取消；对定时任务分别完成、失败、取消，暂扣结果或未读回写。无窗时先观察原进程仍在，放行各自的最后一笔工作后再观察新探测、同代 idle、单次 Dispose 与真实 exit。另在镜像末批投递中启动下一 run，重放旧 trace 的终态和显式释放，确认新租约仍阻塞回收。以上为验收步骤，不代表已运行。
   - 按 §4.4 分别让 Source 逻辑替换重试耗尽、候选投递抛错、ACK 超时、等待 ACK 时再次断线或 Host 退出。核对 A 的重连/断连遮罩、失效端口注销、迟到 ACK 不复活、手机共享端口仍可用；没有任务停止、失败或旧输入重投。以主动关闭无错、A→B→C 成功、窗口换 Host 后旧 exit 为反例。
8. 清理所有目标文件中的临时占位、TODO/FIXME、冲突标记；静态复核 owner 唯一性、lease 代际、stale-run、事件顺序和 import/export 闭合。

## 8. 已确认的 UI 取证缺口（2026-12-27）

- 忙接管拒绝是上一次请求的结果，不是永久运行事实。当前窗口下一次显式 `getSessionAccess` 必须重新取证；若仍是只读，保留“接管会话”入口并清除旧的 `ownerBusy` 展示标记。不能因 access 状态仍为 `failed` 而跳过这次更新，也不能自动升级写权限。
- UI 状态更新必须同时比较 notice state 与 `ownerBusy`，避免同一 state 的 refresh 被短路后永久显示“原窗口仍在执行”。`backgroundWorks` 仍只来自当前 live projection，不能用该提示替代 Hub/TaskRealtimeBus 的忙裁决。
- 该修复只更新产品提示投影，不新增 lease、队列、缓存或权限事实；写操作仍须在调用时再次经当前 attachment、subscription generation 和 `canWriteSession` 校验。

## 7. 非目标

- 不实现独立 daemon、跨应用实例共享 registry、远程 workspace 的本机写接管或自动后台重开。
- 不持久化只读 lease、消息 projection、任务队列、stream frame 或运行状态副本。
- 不通过 Main 复制 Host/CLI 的会话业务状态；不新增共享协议字段、第二套执行租约或第二个状态表。

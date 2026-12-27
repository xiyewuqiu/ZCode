# V4 conversation attach/recovery contract

本模块负责 V4 对话的展示、输入草稿和接管/恢复交互；会话事实、写租约、只读 lease、命令准入与协议帧仍由 Host/Main/CLI 所有。本模块不新增或修改协议字段。Composer 的草稿 owner、JSX 后缀和公开 barrel 约束见 `composer/CONTRACT.md`。`v4/index.ts` 只转出既有 composer owner 的公开命令与类型；草稿事实仍唯一归 `composerDraftStore.ts`，barrel 不创建缓存或第二份状态。

## 接管与写入边界

- `useDesktopSessionAccess` 投影当前 attachment 的 `owner | readonly | unavailable`；UI 不据连接就绪、旧快照或 pane 聚焦推断写权。
- `canWriteSession()` 是所有会话写操作的最终 UI 门禁。按钮、对话框、恢复入口和窗口级 Escape 在事件执行时都必须重新检查它；迟到回调失败关闭，不得绕过门禁发送 `stop`、审批、设置、输入或附件写入。
- 只读会话可以继续展示权威历史和仍在途的真实帧，但不提供编辑器、发送、停止或审批入口。只读快捷键不得因为隐藏编辑器、焦点变化或窗口级监听而触发写命令。
- owner 失联是旧 attachment 的不可用状态，不是新的工作区故障。保留最后一个真实投影，显示断开/重连语义；只有用户显式重连、重新挂接或接管后才建立新代订阅，不自动重放旧写入。
- 接管失败保持只读和原历史；成功后先由 transport/store 建立新的订阅代际，再恢复编辑能力。旧 owner/旧 attachment 的异步回执不得改变新代 UI 或取得写权。

## Transport 与恢复

- 每个 session 的 `stopping` 或 `faulted` 生命周期都推进 transport session generation；请求在握手、调用和回执后均校验 attachment、runtime 和 session 代际。
- `PendingCommandRegistry` 只保存 renderer 恢复线索，不是命令事实源，不自动发命令。结果未知永远不可重发；只有权威确认已丢弃且用户仍拥有当前会话写权时，才显示一次显式重发入口。
- 恢复提示必须区分“结果未知”和“已确认丢弃”：前者要求用户先核实，不诱导重发；后者允许用户确认后重新生成命令 ID。跨 workspace identity、session、draft scope 或 attachment 代际的旧账本不得被消费。

## 真实会话重连与历史（B11）

依据 [总规格 §4.1.0](../../../../docs/specs/desktop-agent-evolution.md)、[重挂 §13](../../../../docs/specs/session-resident-attach.md) 与 [同步 §2.1–2.2](../../../../docs/v4-refactor/04-sync-and-recovery.md)。Desktop 连续交付与 Web 可回放交付共用同一投影，均不复制 CLI `CommandInbox`。

```text
endpoint + workspaceKey → SessionDataLayer → topic entry / lease → ConversationProjectionStore
  subscribe ACK(subId, logEpoch) → activate → snapshot 或与已应用 base 衔接的 delta
  缺口 → 单次在途 resync → 核对 ACK 和 recovery 帧 → 尚有更高在线水位才继续补缺
  首行游标 → rows/range → 复核读取身份与分支 → 前插到最新尾窗，不推进订阅水位
  当前投影 → 同次通知撤下命中的 overlay；带 workspaceKey 的投影或查询 → registry 对账
```

- ACK 与完整恢复帧可逆序到达。首快照前的在线增量不能套用旧画面；从触发缺口的那一帧起只记最高有效增量水位，不能被异会话快照抬高。迟到的低水位不能覆盖新投影；已被更新在线快照覆盖的早到恢复帧仅收口。服务端仍未覆盖请求前已知的缺口时最多强制一次全量，不循环续传。
- `optimisticCommands` 只保存投递展示标识；队列、真实用户行、压缩标记及有归因的中断/失败回收展示，历史分页同样生效。连接代际撤销时清除旧 overlay、编辑等待及其观察计时器，不由缺席推断命令失败或重发。`PendingCommandRegistry.reconcileSnapshot(snapshot, workspaceKey)` 的来源键由视图传入 `workspaceIdentity?.trim() || workspacePath`，不可从同名 session 或正文推断；无来源不消费已绑定条目。查询仅结算原工作区、原批次、仍存活的同一条目。
- 验收交错：新订阅首帧前收到增量；恢复帧早于 ACK 且被同水位在线快照超越；恢复中在线水位连续升高；同路径不同远端对账；`forget → acquire` 后旧查询回包；历史请求期间尾部增长、同游标换快照、分支裁剪、重复页或空页。无进展不得发布空更新或假报目录已完成。以上为验收要求，非运行结果。

### 换代、多视图和长历史验收（B11）

```text
registry 当前 attachment → commit 激活物理连接 → 旧代失效 → 每个 topic 一次重订
  同会话 pane A / B → 同一 store → 同一次目录读取 → 校验原分支 → 一次发布
  resync 请求 → ACK 与完整 recovery 帧配对 → 已被 online 覆盖只收口，否则原子应用
```

- 相同 endpoint 与 workspaceKey 重绑 attachment（包括复用 service 对象）后，旧租约迟到激活不能回切；旧连接的快照对账和在途查询（含无 session 的创建查询）不能结算新代。失联 owner 不因 `ready`、代理切换或普通重试重新申请执行权。代理换代只携已应用 base，撤下旧订阅与置为未就绪必须同次通知。
- 同一轮恢复中，online 全量先于同水位 recovery 到达，或两者交换 ACK 前后顺序，均保留已应用的在线内容和已补历史；不能以迟到帧回退同 epoch 的 revision。新的在线同水位重投影仍可整体替换。initial / recovery 不重放插件实时通知。
- 两个视图同时请求同一目录应共享读取，不因第二个视图再查询一次计划，也不能让旧分支结果清掉新读取。分页只前插实际推进的页；达到页预算仍有历史时不报 `hydrated`，允许后续按需继续。裁剪跨出已加载尾窗导致首行或总数不可推导时，由同订阅全量恢复，不能把空窗当作会话起点。
- 权威增量只按帧最终可见的行交接展示，流式文本和无关状态更新不重复遍历已加载历史；完整快照和分页仍核对真实输入锚点。以上是静态验收场景，未声明运行结果。

### 展示与恢复接线（G51 / B11）

- `usePendingCommandRecovery` 订阅 registry 的 revision；用当前可读投影确认来源，用同一订阅代的观察者共享 `reconcileSession(sessionId, query, workspaceKey, scope?)`。换代即使复用 subId 也不得加入旧批次；最后一位观察者离开后旧结果不再结算。独立首发预查仍支持三参数形式。
- 横幅、候选和消费共用 `isReplayableDiscard`。只有已确证的 `startNow` 丢弃可显式消费；未知、过期或关闭的提示不得产生新输入。权限、插件及问答响应须复核订阅代和请求身份；同一请求并发确认只发一次，旧 ACK 不清后继草稿。
- `stop` 在传输边界必须同时携带非空 session 与 `expectedForegroundExecutionId`，不从新画面补猜目标。验收见 [同步 §5.1](../../../../docs/v4-refactor/04-sync-and-recovery.md)。
- `consumeReplay({ sessionId, commandId })` 仍以原条目为键；首发即使已归入正式会话，也只在用户确认后生成 `sessionId: null` 的新创建请求。`outcomeUnknown` 不是失败结算，关闭横幅或收到无结论查询不得中断后续权威对账。查到首发归属后，要用已显示的同源快照再次核对，不等待下一次流式更新。
- `connect({ forceSnapshot: true, resetLifecycle: true })` 是手动重挂入口，不携旧初始化写请求。失联后的重挂失败仍保留原失联门禁，预查 `ready` 不算重挂成功。上游同步回放按当前监听处理，已撤销监听的迟到回调无效。相同编号的订阅重建也要更换交互身份；弹窗待提交、首次操作暂停意图及应答错误仅属于原请求，不能跨代继承。Settings 审核只在当前工作区、当前请求的目标完整匹配时上行。

- 副屏 `createSelectionSideSession` 不是普通输入重发候选。按 `workspaceKey + parentSessionId + 原 commandId` 保留一次创建线索，裸创建和不同 `firstInput` 分开核实。显式再次操作先走 `recoverSelectionSideSession({ workspaceKey, sessionId, payload, query, isCurrent })`；仅没有原记录时返回 `null` 允许创建。已有记录只查原号，无法确认 child 时保留并中止；已确认 child 返回 `{ sessionId, inputAccepted }`，只有 `input.inputId` 命中原命令号才证明首输入。只有 child 则允许查看，保留未确认正文和线索，不补发。

- `editUserQuery` 仅当 `replacementKind` 为 `createSelectionSideSession` 时加入这条查账路径。用 `target.rowId/entityId + newText` 区分编辑动作和普通创建；不保存编辑的执行材料，不重放裁剪或文件回退。

## UI 设计与文案

- 遵守 `DESIGN.md` 的语义 surface、`text-ui-*` 字号、主题和中英文国际化规则。只读、断开、接管失败和恢复提示不能使用会暗示成功或已恢复的文案。
- 缓存观测文案区分 `chat.contextUsage.cacheObservation.baseline`（首次观测/基线重置）与 `.changed`（可缓存前缀变化）；不得把两者合并成含糊的“冷缓存”状态。

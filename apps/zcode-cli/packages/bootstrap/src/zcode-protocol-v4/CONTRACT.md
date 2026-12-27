# V4 CLI 命令准入与投影合同

`index.ts` 汇集宿主已有的命令、投影和发布接口；浏览器回放仍单独使用 `replay.ts`，不加载 gateway。协议字段与校验归 `@zcode/shared/zcode-protocol-v4`。

## 投影与订阅边界

```text
运行事件 / 冷恢复 → ProductProjection → conversation publisher
                                    └→ 会话摘要 → workspace 的 sessions-index publisher
发布器日志 → 按订阅游标取增量或快照 → reserve → 本地整批入队 → commit → sentSeq
```

- `projection-rows.ts` 构造自包含行；`projection-state.ts` 从同一快照派生可用性和输入路由，判定 revision。二者不做命令准入。详见[会话投影规格](../../../../../../docs/v4-refactor/02-projection.md)。
- `sessions-index-projection.ts` 派生摘要、保留冷种子基线并判等。`sessions-index-publisher.ts` 区分源游标与索引水位；同一来源的迟到快照不能覆盖新值，同水位可更新元信息。原 registry 按 workspace 串行化打开，节流器只影响发布节奏。详见[会话索引规格](../../../../../../docs/v4-refactor/14-sessions-index.md)。
- `topic-frame-reservation.ts` 是三类 publisher 的共享入口。`projection-support/index.ts` 汇集订阅、预留与回执原语；`topic-subscriptions.ts` 负责代际和提交，`retained-topic-log.ts` 只负责有界连续窗。index/config 共用状态打帧，conversation 自行裁决投递 profile。日志缺口用快照恢复，已对齐的空增量不是缺口。
- 初订替换或同订阅修复只有尚未被接替的预留可回滚；重试复用原逻辑帧，提交只代表本地入队，不等客户端 ACK。桌面连续流与远端补帧共享原投影，不共享订阅水位。回归场景见 `tests/sessions-index-projection.test.ts` 和 `tests/topic-publisher-reservation.test.ts`。

## Command Inbox

本目录的命令准入由 `commands/inbox.ts` 独占；根级 `command-inbox.ts` 仅保留兼容重导出。`commands/index.ts` 是命令子域的显式桶，`commands/executor.ts` 与 handlers 只消费已经准入的信封，不维护第二份 accepted 队列、幂等表或 session admission 顺序。`persistent-command-*.ts` 和 `create-session-command-fact.ts` 只负责从权威持久事实读写/推导回执，不负责重新执行命令。

## 状态所有者与边界

```text
wire envelope
    │
    ▼
CommandInbox（唯一准入 owner）
    ├─ schema / session bucket / request identity
    ├─ per-session FIFO gate（持有到 settle）
    ├─ inFlight / liveInput / settled-LRU
    └─ persistent lookup（transcript → timeline → child → discarded）
             │
             ▼
        gateway executor / handlers
             │
             ├─ durable admission → Core（不等整轮模型结束）
             └─ failed / cancelled / noop final
                    │
                    ▼
        settle → 发布同一 final ACK → release gate
```

```text
desktop-continuous / web-remote-replayable → 可信路由及 owner/lease → 同一 Inbox
  断线 → 只摘本连接 → 原键 query / retry 跟随原 final
  换代或网关关闭 → 封新写 → 等待中的写复核 → 已落账未执行则取消 → 已执行按真实结果收口
```

- `CommandInbox` 是唯一 accepted admission owner。普通写、创建目标会话的首发、队列内部提升共用目标 session 的 FIFO；控制命令可以按不冲突的 stop/background/interaction 目标并行，但每个目标仍只有一个 gate，不建立旁路队列。
- `inFlight` 与已被接受但仍可由队列/引导引用的 `liveInput` 永远 pinned；只有终态事实进入每 session 最多 512 条的 settled LRU。`settle` 幂等，必须释放原 gate；失败也必须释放，不能让后续 admission 死锁。
- `createSession` 的 wire key 是 `{sessionId:null, commandId}`，但携带预留 `payload.sessionId` 的首发同时占用目标 session gate；global ACK 的持久回源只能通过 `queue_<commandId>` 找到真实 session，不能凭正文、时间或另一个 session 猜测。

## 幂等与冲突

- 同 `{sessionId, commandId}` 的重试复用原 entry/final promise；accepted/noop 终态以 `duplicate` 回放原 `result`，failed/stale/rejected 保持原失败状态，绝不能把失败伪装成 duplicate/accepted。
- request identity 是 `clientId + type + 规范化 payload` 的摘要。`issuedAt`、重试时的 CAS 水位、Host 派生的 createSession roots/灰度字段、输入来源展示 `title`、单次 `modelExecution.requestAuth` 不参与摘要；其它载荷字段参与。已有持久事实缺少摘要时只能按 commandId 回放，不能从派生 intent 或编辑后的正文猜摘要。
- 同 key 异载荷在 in-flight、live、settled 或持久事实携带原摘要时返回 `rejected/proto.commandConflict`，不等待原副作用、不改写原 ACK；摘要只在 inbox/index 内部使用，不进入 wire ACK。
- 宿主回调可同步重入。查账前登记本键读取，普通写在生命周期探测与捕获执行目标前占位并排定 FIFO；探测抛错也须完成原 final 并释放原排位。回调不得等待自身持有的 final 或后继普通写。只读查询期间出现的同代 live / settled 优先，已读到的原摘要不得丢失。
- 关闭检查沿用 Inbox 选定的目标（含预留 ID 的创建），覆盖等待 FIFO、查账、冷准备及 gateway 异步落账返回；无预留 ID 的全局创建也受网关封写约束。已关闭网关不接受迟到的 pending 投影。连接关闭不是网关关闭，不能取消已提交命令。
- 内部队首提升与普通写一样，在宿主探测前占原会话 FIFO。显式指定前台的停止先占该前台的控制位再调用捕获钩子；另一前台的控制仍能并行。
- `stop` 按原键和意图去重，`expectedForegroundExecutionId` 属于意图。同号同目标重入只跟随一次，已知原摘要时同号改目标（含删目标）冲突；LRU 淘汰且无持久事实时查询仍为 `unknown`。内部 V4 兼容解析旧空载荷，但任何无原执行 ID 的 wire stop 都不能进入执行；没有可回放的事实时以 `noop/guard.stopTargetChanged` 收口，不从捕获钩子、当前轮、turnId 或控制器补目标。非法标识拒绝。直接调用本地旧 controller 的兼容路径不派发无令牌的 Core stop。禁止根据 `unknown` 自动重发或新增历史表。
- 原执行控制位 → 捕获原代 → 等 FIFO/查账 → guard → gateway 异步准入后复核 → executor → Core 按原 ID 取消；任一等待中换代都不得改投。无合法原目标的 V4 stop 在入站探测时也不捕获实时执行，由 Inbox 查原键裁决；不影响旧 `session/stop` 的独立屏障。
- 抢占成功后以原实例空闲句柄交接，附件解析后先复核原代再做模型预检，重发、队列提升、分支裁剪在跨 await 后复核。目标写入已提交则通知失败不反向退回队列；压缩提升移除原项后换绑，不向替代实例发 ready。续跑接管后由原 runtime 归还租约一次，未接管由调用者释放，不按可变模式猜测。
- unknown 不缓存。持久读取异常逐 key 返回 `failed/fault.command.queryUnavailable`，不能降级为 unknown，也不能自动重试副作用。

### 副屏创建与首输入

- `createSelectionSideSession`（含 `editUserQuery` 转副屏）以 **child 原子提交** 为创建成功边界。提交前失败沿用原失败语义；提交后即使注册、绑定、换代或首输入失败，原 ACK 和同号 `commands/query` 仍为 `accepted`，`result` 保留 `{ type: "createSelectionSideSession", sessionId }`，同号重试为 `duplicate`。此处接受的是创建，不保证 Host 仍持有 child，也不替代 Host 绑定校验。热回执可用 `reasonCode` 说明后续失败；冷查只有创建事实时不补原因、也不补 `input`。
- 带 `firstInput` 时，必须在原 child 上取得 `dispatch.state === "admitted"`、`sourceCommandId`、`queueItemId`、`clientId` 和 `sendText` 正文均匹配的持久准入，且 Core 明确接纳（`started_turn` 或 `queued` 命中原 queueItemId），才返回 `result.input`，其中 `inputId` 固定为原 `commandId`。不等整轮完成。缺失或错配的准入不得启动输入、不得代为取消；明确启动失败只按原 child 和已核对的准入键取消。`fault.command.outcomeUnknown` 不作确定失败处理，不取消、不重投。
- 同一 `{parentSessionId, commandId}` 只复用原 child。无首输入或只有 child 创建事实时省略 `input`，不能推断首输入已经投递或尚未投递。无任何事实时 `commands/query` 为 `unknown`，仅可继续查原键，不能据此自动重发。断连和冷恢复均不补建 child、不重新绑定或补投输入。

```text
Inbox 占原键 → handler 请求 Host 原子提交 child → 校验绑定及原 owner → child 账本 → Core 准入
                              │                            │                │
                              └──── 后续失败或不确定 ──────┴── child-only   └── 匹配才附 input
                                                        ↓
                               Inbox settle 一次 → query 读原 ACK / 重试回放 duplicate
```

## 持久化顺序与重启

查询顺序固定为：内存 `inFlight → liveInput → settled`，然后持久 `transcript anchor → timeline marker → child fact → discarded session_input`。所有命中必须严格匹配 `sourceCommandId`/`commandId` 和 session；child result、noop、input disposition 等终态不能被裸 marker 覆盖。

`session_input` 生命周期遵循：

```text
admitted → promoted（与 user message 原子落盘）
         ├→ cancelled（用户删除/清空）
         ├→ discarded(session_resumed)
         └→ failed（执行失败）
```

只有 `admitted` 而无确定事实时返回 `failed/fault.command.outcomeUnknown` 并要求确认，不能替它 promotion、settle 或重新执行。global create 的 promoted firstInput 回放原 session、delivery 和 messageId；promotion 前仅认可同会话唯一真实用户锚点，核对非空消息 ID、command / queue / client / kind、两种 intent 一致及 canonical 已 drained；不凭合成行、冲突元数据或未决账本推断成功。

`TurnSteerDiscarded` 的 `user_removed`、`turn_cancelled`、`turn_failed` 对应原队列项的 `failed/fault.command.inputCancelled`，解 pin 时保留原摘要；取消若先于 execute 返回，迟到的接受不能覆盖失败，仍等原执行收尾才放行后继。`promoted` 只摘投影，drain 不是取消；`session_resumed` 不证明丢弃，仅持久 `discarded/session_resumed` 可返回 `fault.command.inputDiscardedOnRestart`。

持久索引按 session 惰性单飞加载，workspace key 固定为 `workspaceIdentity?.trim() || workspacePath`；增量写入必须校验同一 workspace、同 key 的摘要冲突，并在旧代失效后拒绝旧写覆盖新代。

## CLI 验收场景

1. 同一 session 的两个普通命令按 admission 顺序拿到单调 `admissionSeq`；不同 session 可并行；首条未 settle 时后条不能越过。
2. 同 key 并发重试只产生一个 execute；首条 settle 后重试回放完整 result；同 key 异 payload 在在途和冷回源两种情况下均 conflict。
3. accepted、noop、failed、取消分别收口为稳定终态；失败/取消释放 FIFO，后续命令仍可准入，重试不会二次执行。
4. query 与 execute 同 key 共用一次持久读取和 final；execute 已占位或 live pin 后 query 不能返回 unknown；unknown 不缓存，后续事实出现可命中。
5. transcript/timeline/child/discarded 按固定优先级精确命中；损坏回执、跨 session/跨 workspace 事实、摘要冲突均显式返回 query unavailable 或 conflict，不补写事实。
6. CLI 重启后 global create 通过 `queue_<commandId>` 恢复 promoted 结果；admitted 返回 outcomeUnknown；session_resumed discarded 返回 inputDiscardedOnRestart；没有事实时保持 unknown。
7. 副屏创建后模拟注册/绑定失败、首输入账本缺失或错配、Core 拒绝与未知：热查询、同号重试及重启后的 child fact 始终指向同一 child，不出现假 `input`。成功首输入的热回放保留原命令号，只有创建事实的冷回放不重投；查无事实也不触发执行。

本合同不规定 executor/handler 的业务副作用；它们必须通过本目录暴露的 admission/settle 边界接入，不能绕过 inbox 写入 accepted 状态。

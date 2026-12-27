# V4 CLI Command Inbox 合同

本目录的命令准入由 `command-inbox.ts` 独占；`commands/executor.ts` 与 handlers 只消费已经准入的信封，不维护第二份 accepted 队列、幂等表或 session admission 顺序。`persistent-command-*.ts` 和 `create-session-command-fact.ts` 只负责从权威持久事实读写/推导回执，不负责重新执行命令。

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
- 关闭检查沿用 Inbox 选定的目标（含预留 ID 的创建），覆盖等待 FIFO、查账、冷准备及 gateway 异步落账返回；无预留 ID 的全局创建也受网关封写约束。连接关闭不是网关关闭，不能取消已提交命令。
- unknown 不缓存。持久读取异常逐 key 返回 `failed/fault.command.queryUnavailable`，不能降级为 unknown，也不能自动重试副作用。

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

本合同不规定 executor/handler 的业务副作用；它们必须通过本目录暴露的 admission/settle 边界接入，不能绕过 inbox 写入 accepted 状态。

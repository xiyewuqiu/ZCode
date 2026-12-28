# Session 执行恢复：活跃任务 checkpoint 与崩溃恢复分级

> 实现契约，非运行验证记录。范围：CLI runtime 的 session resume/recovery 与现有 session journal checkpoint 投影。
> 本文不新增状态表、队列、租约或共享协议；恢复事实继续通过现有 `session_resumed` 内部投影表达。

## 1. 目标与边界

进程在活跃轮次中崩溃、退出或失去连接后，下一次打开会话必须能够回答两个不同的问题：

1. 哪些历史和状态已经持久化，可以安全地水化到新的 runtime；
2. 上一个 runtime 在执行边界上留下了哪些证据，哪些结果仍然未知，是否只能等待用户确认。

恢复不是执行续跑。恢复过程不得重建旧 runner、调用模型、调用工具 handler、重新 admission、恢复旧审批等待者或把旧 `callID` 当作外部系统幂等令牌。`executionResumed` 永远为 `false`。

当前源码的 runtime recovery 物理路径是：

- `apps/zcode-cli/packages/core/src/runtime/methods/recovery/**`
- `apps/zcode-cli/packages/core/src/runtime/methods/resume-recovery.ts`
- `apps/zcode-cli/packages/core/src/runtime/methods/resume-recovery-checkpoint.ts`

它们由 `methods/index.ts` 安装到 `AgentRuntime`。不要另外创建 `runtime/recovery` 平行实现；移动目录会制造重复入口和无意义的 import 扩散。

## 2. 唯一所有者与事件顺序

```text
SessionLifecycleController
  → registerSessionRuntime / 独占 reservation
  → AgentRuntime.resumeFromStore(coldRecoveryOwner=true)
      → journal/SQLite 已提交事实校验
      → transcript 与 branch/revert 水化
      → executionConfig、todo、target 等状态读取
      → checkpoint 与 message/part/usage 联合分级
      → session_input / steer / approval 旧投影对账
      → 形成 retryable candidate 与 unknown-effect confirmation
      → 发布 session_resumed
      → finishRecovery，允许新准入
  → lifecycle release reservation
```

- `SessionLifecycleController` 是运行实例、在途操作和独占 reservation 的唯一 owner。
- `SessionStore` 的既有 journal、SQLite projection、session input ledger 和 runtime presence 是唯一持久事实来源。
- `AgentRuntime` 只在持有 cold recovery reservation 时读取并收口旧的 admitted input、pending steer 和旧执行投影。
- 普通 warm resume、fork、子代理恢复和已经开始执行的 runtime 只能做 `historyOnly` 水化，不能扫账本、退役旧输入或生成新的恢复凭据。
- `finishRecovery` 只能在 `session_resumed` 成功追加之后调用。发布失败、输入对账失败或事实读取失败时，保留 checkpoint 和 `fault.command.outcomeUnknown` 证据，不为了宣布恢复成功而清除它们。

## 3. 活跃任务 checkpoint

checkpoint 使用现有保留 entry：

```text
runtime/recovery_checkpoint:<sessionId>
```

版本 1 的事实包含：

- `sessionId`、`branchGeneration`、`turnId`、`userMessageId`；
- assistant message/status；
- 每个本地工具 part 的 `partId`、`toolCallId`、工具名和状态；
- 每个工具 usage 的工具身份、只读/破坏性/side-effect scope 归纳、状态和审批状态；
- 该批 journal 位置 `journalSeq`。

checkpoint 规则：

1. 只在现有 runtime reservation 的 `(sessionId, owner token, processId)` 仍匹配时推进；
2. 只在真实业务事实和 journal/watermark 同一个 `BEGIN IMMEDIATE` 内提交；
3. 新真实 user message 首次开启轮次时建立边界，后续 assistant、tool part、tool usage、turn usage 和终态在同一条 entry 上推进；
4. 普通 entry、fork 副本、rewind 后迟到的 usage、打开、活动时间或进度字节不签发新分支凭据；
5. checkpoint 不复制正文、工具输入输出、附件、请求摘要或 reservation token；
6. 同一已提交事实重复写入必须幂等，不改变执行语义；
7. checkpoint 缺失不是损坏，checkpoint 解析失败、session/ID 不匹配、journal 位置越界或与当前 branch/history 不一致必须显式标记为 `invalid` 或 `stale`，不能猜测执行结果。

`journalSeq` 是已提交事实的位置，不是命令重放令牌，也不授予任何执行权限。

## 4. 五类恢复事实

五类事实互相独立，任何一类都不能为另一类签发执行权。

| 层级 | 唯一事实来源 | 恢复动作 | 明确禁止 |
| --- | --- | --- | --- |
| 历史 | journal 已提交的 session/message/part projection | 只读水化 transcript，按 branch/revert 选择 active history | 不把历史正文、journal seq 或文件快照重投为命令 |
| 状态 | session 行、branch/revert、execution entry、todo/target 读取结果 | 恢复可用的 branch、execution config、目标和待办；读取失败写成 `unavailable` | 不用状态读取创建 runtime、刷新 lease 或修改队列 |
| 执行 | checkpoint 与同批 message/part、tool usage、turn usage 的联合证据 | 只投影 `open`、`completed`、`failed`、`cancelled` 或 `interrupted` 语义 | 不用单个 assistant 终态、usage 行或 tool part 猜整轮成功 |
| 可重试 | 原始 `session_input` admission/promotion receipt、真实 user message、严格只读工具声明 | 只生成带原 `inputId`/`admittedSequence` 的候选建议，等待既有 admission 入口和显式确认 | 不自动调用模型、工具、handler，不新建队列或命令 |
| 未知副作用 | 无唯一终态的工具、已接纳但无法对账的命令、未决审批和 side-effect scope 证据 | 生成 `requiresExplicitConfirmation`，提示先核实外部状态 | 不盲目重放、补发、代用户批准，不能用“只读”推断覆盖旧执行证据 |

### 4.1 历史与状态

历史恢复只改变新的 runtime 内存上下文，不改变旧 journal。恢复 branch/revert 时，compact preserved segment 可以进入 provider context，但不能冒充时间线 latest anchor。todo/target 读取成功才标记 `loaded`；异常降级为空列表或空目标时仍必须把结构化状态标记为 `unavailable`。

### 4.2 执行分级

checkpoint boundary 只有在下列条件都成立时才是 `verified`：

- entry 唯一、类型正确、session 归属正确且 schema v1 严格通过；
- branchGeneration 与当前 session 一致；
- user message 是当前分支上唯一匹配的真实 user input，拥有有效正文/附件和 real-user anchor；
- assistant、turn、tool part 与 checkpoint 逐项匹配；
- 本地 tool declaration 与 checkpoint 的工具名、call ID、part ID 和状态一致；
- provider-native tool 的同号结果不替代本地 handler 证据。

**声明唯一性（2026-12-28）**：冷恢复按活动分支上的同一 session、真实父消息和 turn 统计本地 `callID`，包括不同 assistant 的声明；缺少轮次锚点时只在原 assistant 内判重。不跨轮次凑证据，provider-native 和浏览器截图不参与本地计数。相同 part 在存储中重复提交后若只物化一项，仍按一项处理；物化出多项时，即使工具、输入、位置及状态全同，也不能用历史展示的末项去重替代执行证据。每个未结算分片保留原身份进入 `unknownEffects`；同号全为终态也以首项身份报告一次歧义。已观察的终态计数和模型历史水化不改，但重复组不进 `safeToContinue`，全局不发重试候选。

```text
活动分支 → 冷恢复 owner 按轮次和父消息核对原始声明 → 重复号要求确认 → session_resumed（不执行）
        └→ 历史水化依旧选展示分片，不反向签发回执
```

执行结论必须保守：

- `turnStatus=completed`、assistant completed、没有 incomplete step、没有 unknown effect、所有 usage completed 且没有 requested approval，才是 `completed`；
- `cancelled` 和明确失败优先保留原终态；
- 其余有证据但未闭合的轮次是 `interrupted`；
- 没有 checkpoint 是 `notEvaluated`，有坏 checkpoint 但没有可验证证据是 `unverified`。

### 4.3 可重试候选

候选不是执行许可。只有同时满足以下条件才可投影 `retryableSteps`：

- checkpoint `verified`，opening 仍属于同一 cold recovery；
- 原 user input 有唯一 transcript receipt，且 session input 已经是 `promoted`；
- receipt 的 `sourceCommandId`、`queueItemId`、client、kind、request identity 和 canonical/legacy intent 一致；
- 工具声明唯一匹配同一 assistant、同一 turn、同一 part；
- 原 usage 是 `running`、`readOnly=true`、审批为 `none`；
- 工具声明明确为本地、非 provider-native、非 destructive、side-effect scope 为 `none`、没有 MCP presentation 和 permission side effect；
- opening 未被新准入、编辑锁、审批变化、runtime 执行或关闭打断；
- 当前恢复没有任何需要确认的 unknown effect。

`callID` 只能用于关联本地历史，不能直接传给外部系统作为幂等 key。候选生成后不自动执行，必须由用户确认并复用现有 admission/执行入口。

### 4.4 未知副作用与输入对账

- 用户命令已 admitted 但没有唯一 promotion receipt：落盘为 `failed` + `fault.command.outcomeUnknown`，并在后续恢复中继续呈现；不能写成 discarded，也不能重新投递。
- 旧后台通知没有 promotion receipt：可以条件地 discarded，因为它不是用户命令；写后必须读回终态。
- pending approval 只投影 request/tool 身份和确认要求，不恢复答复 waiter，不复制原始参数，不替用户选择 allow/deny。
- tool part 缺少唯一结果、usage 与 part 不一致、声明冲突、provider-native 结果、审批未决或 side-effect scope 不明确，均进入 `unknownEffects`。
- 任何 `unknownEffects`、unconfirmed queue、outcome-unknown input 或未决审批都会使恢复结果要求显式确认，并加入固定诊断：先核实外部状态，再决定是否重复动作。

## 5. 幂等、竞争和失败边界

- 同一 runtime 的 resume 由 in-memory single-flight 防重入；cold recovery 在 runtime 已经有 active/queued work 时拒绝。
- opening 只固定启动时集合；恢复期间用 event sequence 增量刷新。水位倒退、runtime 进入执行/关闭、reservation 不再可用、新输入或审批变化触碰同一 ID 时，旧快照不得继续结算。
- 所有 session input 条件写都必须使用原 session、admitted sequence、delivery 和 payload 快照复核；写后重新读取，竞争输给其他终态时以读回事实为准。
- `promoted`、`failed/outcomeUnknown` 和 `discarded/session_resumed` 的重复对账不产生第二次 promotion 或新的执行动作。
- 只有冷恢复 owner 可收敛活动分支上 `started` / `retrying` 的压缩记录。按写入端的 `createPartId(已生成的压缩分片 ID + "_timeline")` 定位 marker，不能用未加前缀的种子代替分片 ID。目标位置已有 marker 时，会话、消息、类型和 `operationId` 必须一致；一致则保留原 `sourceCommandId`，冲突则在覆盖该记录、结算输入及发布 `session_resumed` 前拒绝恢复。
- `session_resumed` 追加失败时不调用 `finishRecovery`，不清 checkpoint，不把未知结果改成成功；调用方可以在保留证据的前提下再次恢复。
- 任何事实读取或 checkpoint 校验失败都必须保留原数据并显式失败，不能用空值、时间或相邻轮次推断成功。

## 6. 验收场景契约

下列是实现验收条件，不是本地测试结果：

1. 活跃真实输入、assistant open、只读工具 running 的 checkpoint 可以在 verified boundary 下生成 retryable candidate，但恢复过程中模型和 handler 调用次数保持为零；
2. 同一工具声明存在重复 call ID、输入或 declaration 位置冲突时，候选被撤销并进入 unknown effect；
3. provider-native 同号回执不能替本地 tool execution 结算；
4. usage 已 completed 但唯一 tool receipt 缺失时，执行不会被判定为 completed；
5. 已 admitted 用户命令无 promotion receipt 时，恢复结果包含 outcome-unknown，下一次恢复继续呈现，不能自动重发；
6. 后台通知无 receipt 时只允许 discarded/session_resumed，且重复恢复不重复写终态；
7. pending approval 只显示确认事实，不恢复 waiter 或自动批准；
8. todo/target 读取异常时恢复仍可水化 transcript，但事件状态分别为 `unavailable`；
9. stale、invalid、missing checkpoint 不会制造新的执行凭据；
10. `session_resumed` 发布失败时 checkpoint、journal 和 outcome-unknown 证据仍保留；
11. warm/history-only resume 不扫旧输入、不修改旧队列、不判定仍在运行的 tool 为中断；
12. 任何未知副作用都会让 `requiresConfirmation` 为真，并阻止 `retryableSteps` 生成；
13. `historyFirst` 恢复失败后发送新 rename/delete：保留可读历史，返回 `guard.runtimeInitializationFailed`，不重跑恢复或执行写操作；原键已有回执仍按原裁决回放。恢复中到达的同类命令只等待原 READY，不因旧 opening 结束另启一次恢复。

## 7. 与 C5 写准入的交接

旧 `session/resume` 是显式生命周期请求，不是恢复失败后的自动重试。按[旧 RPC 屏障](./command-admission.md#8-验收场景)固定规范化目标；关闭排空时登记表暂时缺席不代表可冷启动。迟到的热恢复或快照失效只返回冲突，不再调用激活、模型、工具或输入派发，也不代替用户确认未知副作用。

```text
server 固定真实目标 → CommandInbox 原键查账 ── 命中 → 回放，不激活
                                      └─ 未命中 → 冷 rename/delete 复用原 opening 和 READY
                                                    ├─ failed → 保留历史，拒绝新写
                                                    └─ ready → 原 Inbox 裁决 → 执行与结算
```

历史首帧、运行实例入册都不是执行就绪凭据。桌面连续流和远端可回放流共用同一次激活；只有显式生命周期操作或携带匹配失败 `attemptId` 的订阅重试可重启失败尝试。普通写不能借用失败编号。详情见[冷恢复与运行时激活](../v4-refactor/17-cold-resume-runtime-activation.md)与[命令准入](./command-admission.md)。

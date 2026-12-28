# CLI 工具并发与流式准入规格

> 状态：C15 资源准入与 R6 流式收集、相邻只读组派发已有实现（2026-12-27）。下文场景是验收要求，不是测试通过记录。组开始投影与实际拿票的差异见文末。
> 适用 `apps/zcode-cli/packages/core`。跨进程协议、shared 类型、Agent 生命周期及模型请求限流不在本项范围。上位：[平台并行执行合同](./desktop-agent-evolution.md)；等待语义：[await_members](./subagent-await-members.md)。

## C15：进程内工作区与模型在飞预算

```text
流式单项 / execute / batch / parallelGroups
  → 每批快照工作区与实际模型 → 资源分类（含别名、Deferred）
    ├─ 代理及控制调用 → executor 本地资源
    └─ 叶子工具 → 工作区 coordinator → 资源槽 + 模型预算 + 本批可选窄限额同时满足才发一张票
       等待取消 → 摘除两层队列、轮转唤醒；实际 entry 变化 → 先还整票，再排新队
  → 结果已结算且 handler 已退出 → 幂等归还整票 → 唤醒不同资源 → 空闲即清表
```

- 同一进程按 `getWorkspaceIdentity()`、`workspaceIdentity`（去空白）、`workspaceKey`、
  `indexWorkspaceRoot`、工作区根路径依次回退，并带上 `remoteSessionId`。模型以本次
  `options.model ?? deps.model` 的 `(providerId, modelId)` 为准，不看对象地址、会话或展示名。
  使用结构化元组避免分隔符碰撞。无模型时共享该工作区的缺省桶；没有可识别工作区时不跨
  executor 合并（默认 `.` 不算身份），两者都缺席时保留旧入口的本地分资源语义。
- 同一工作区、同一模型的叶子工具跨 executor、跨资源合计在飞不超过 `deps.maxConcurrency`。
  同时遵守下表的资源槽；写入类同一 scope 在同一工作区跨模型互斥，换模型不能扩写槽。
  不同宽度的 executor 重叠时，在飞票和新请求中的较窄上限生效，不能由首批永久定宽。
  单批显式收窄只约束自己的派发，不预占其它批次预算。任何等待者都不持有部分资源。
- Agent/Task 只占本 executor 的调用槽；`session`、`userInteraction` 控制工具与等待其它执行
  的 `TaskOutput`、`await_members`、`WaitSessions` 使用本地工具槽，不占被等待方所需的共享
  预算、批次额度或读槽。显式写入、network 契约仍优先。准入器不限制成员总数（单次等待仍有工具入参上限），成员
  真正使用资源时才排队；等待工具本身仍有本地容量，且不越过串行组和依赖边界。
- 显式窄批次仍按资源分别提交有限 worker。工作区写锁被占时，同组可用的读工具不必等写；
  已满的批次暂不参与资源竞争，不能挡住其他批次或流式单项。额度归还后恢复原排位，
  **有派发资格**的同资源请求按到达顺序执行，结果按组内输入顺序收集。切换实际 entry 也
  重新判断本批额度，不能凭原先的控制工具身份绕过限额。额度随整票归还，不随提前返回归还。
- 修复原因（2026-12-28）：空名在 runner 前就可能被调度或资源规划查表，误借真实工具的并发或权限声明。
  空字符串与纯空白名保留原名和调用 ID，流式预判按缺失注册项建立栅栏，不提前执行；普通调度、
  单批规划、跨组探测和结果结算均不得为它查注册表。仍走原有未找到分支，只发一次 `ToolCallError`，
  不访问迟到解析、Hook、权限或 handler，不把合法工具 `empty_tool_name` 当空名。
  `DeferredToolCall` 内层空白目标也不得查表，按原包装调用返回校验错误，不另建目标调用。
  验收沿用 `tool-executor-trace.test.ts` 的零查表断言，并检查流式后续只读调用不越过空名栅栏。
- 进入批次前已经取消或 shutdown，只按原序补取消事实，不再访问可能已经关闭的工作区或
  注册表；批内异常撤销本批等待，不影响另一 executor，资源释放后其他调用可以立即继续。
- 预算归还、窄队首撤销须重新考虑所有受影响的资源，两层同资源 FIFO，资源轮转，跳过暂时
  无法发票的队首；不同模型、工作区及控制操作不等热资源排空。只保存活动或等待中的工作区，
  不缓存 registry、handler 或 session 状态。取消返回不是 handler 已退出的证据。
- 验收：30 个 Agent/Task 和三个等待调用先全部进入，独立子 executor 的读、网络操作并发峰值仍为
  配置宽度 1；宽度收窄的批次即使被写锁挡住也可派发读工具，排队中的其他资源可被流式调用复用。
  不同 executor 的流式与批次跨 read/network 竞争；模型覆盖、远程隔离、路径回退、
  跨模型写互斥、溢出队列取消与轮转、在飞取消晚退出、换槽和宽度 1 父子互等回归，见
  `apps/zcode-cli/packages/core/tests/tool-concurrency.test.ts`。

## 目标与不变量

1. 普通工具与流式工具共用同一工作区的并发准入器。流式工具不能绕过
   普通工具已经占用的资源槽位，普通工具也不能凭一个旧的 batch 计数压住流式工具。
2. `parallelGroups` 仍是依赖级别和不可并行工具的可解释执行顺序。资源准入是组内执行策略，
   不能把 `parallelGroups` 删除或改成全局 Promise 数量限制。
3. Agent/Task 不使用“所有 Agent 共用一个总计数器”。每个调用有自己的 `agent:<toolCallId>`
   资源，因此 30 个彼此独立、契约声明可并发的 Agent 可以同时进入；workspace、network、
   read 等真正共享的资源仍受各自容量约束。
4. 共享资源的等待采用 FIFO 到达顺序配合资源轮转选择。一个满载或慢速资源不能饿死其它有
   空槽的资源；lease 释放必须幂等。
5. 等待准入的调用可被 `AbortSignal` 移除并返回可投影的 cancelled tool result；已开始的调用
   继续沿用现有 handler/executor 取消链，不通过超时伪造完成。
6. 高水位限制 owner 内等待区的大小，不计正在执行的调用，也不限制成员总数。只有需要等待
   的调用才占等待区；满时停在可取消的 admission waiter。空闲资源可直接发放，已在高水位外
   等待的资源恢复空闲也能独立推进；同 key 跨两层仍按准入到达顺序 FIFO。空出的等待位置按
   资源轮转补入。单批同 key 只按可用并发宽度发起执行链，不为整批预建等待 Promise。
7. `ToolExecutorDeps.maxConcurrency` 同时约束资源槽和工作区内的模型预算；不设所有工作区或
   所有成员的总数上限。批次 `maxConcurrency` 不得扩容或改动等待区高水位。

## 资源归类

| 资源 | key | 容量 | parallelGroups 计数 |
| --- | --- | ---: | --- |
| Agent/Task 调用 | `agent:<toolCallId>` | 1 / 调用 | 否 |
| workspace/git/system 副作用 | `scope:<scope>` | 1 | 是 |
| network | `scope:network` | `maxConcurrency` | 是 |
| 只读或 `none` | `scope:read` | `maxConcurrency` | 是 |
| 控制与等待（见 C15） | `tool:<toolName>`，executor 本地 | `maxConcurrency`，独占声明为 1 | 是 |
| 未声明/其它工具 | `tool:<toolName>` | 安全工具为 `maxConcurrency`，破坏性或明确不可并发为 1 | 是 |

[`concurrency-policy.ts`](../../apps/zcode-cli/packages/core/src/tool/concurrency-policy.ts) 定义逻辑 key 与组计数；[实际准入](../../apps/zcode-cli/packages/core/src/tool/executor/concurrency.ts)再按工作区、模型或 executor 隔离。组计数为“是”不等于消耗模型预算。
资源 key 是 CLI 内部策略，不进入 shared 协议；工具契约元数据（`readOnly`、`destructive`、
`concurrentSafe`、`sideEffectScope`）优先于工具名推断。`permission.sideEffectScope` 优先于
metadata；有明确副作用范围的工具不能因同名或 `readOnly` 标记借用只读槽。Agent/Task 的
独立槽不覆盖显式 workspace/git/system/network 范围，也不放宽调度器的串行要求。

## 所有者与事件顺序

```text
model stream / end-of-stream tool calls
  -> Runtime.scheduleTools -> ToolScheduler
  -> parallelGroups（依赖层级 + 安全并行）
  -> ToolExecutor.executeSchedule（组边界 batch_start） / executeBatch
  -> ToolConcurrencyCoordinator（工作区或 executor 本地，资源公平 + 高水位）
  -> acquire lease -> 复核取消 -> call-runner / handler
  -> 正常返回（含业务失败）或异常拒绝（先撤本批待执行项）
  -> release lease（finally，幂等） -> 同 key 最老等待者，等待区轮转补位
  -> 所有在飞调用结算 -> 按输入顺序返回 / 传播原异常
```

资源在飞计数只归 `ToolConcurrencyCoordinator`；流式调用配对归 `streaming-tool-coordinator`，不拥有资源票。Scheduler 只产生静态计划，不保存执行中计数。
`ToolScheduleItem` 的 `resourceKey`、`resourceCapacity`、`countsTowardParallelGroupLimit` 为
可选诊断字段，调度器产出时填充，旧计划可省略；实际准入读当前注册表，不信任外部计划扩容。
普通工具与 `streaming-tool-coordinator` 都走 `runtime.executeTools`，因此流式提前执行和普通
批次在同一资源域共享 lease 表和背压规则。

## 流式提前执行的提交边界（R6）

流式工具不另建一套 executor 或 scheduler；符合提前执行条件的已闭合调用仍经 `Runtime.scheduleTools`、现有
`parallelGroups` 和 `runtime.executeTools`，再由工作区 coordinator 发放 lease。这样同一工作区的冲突资源
仍按容量竞争同一资源；独立 executor 不代表独立工作区预算。同一段流中的其他合格调用可并发申请剩余容量。

```text
model tool_call 到达（按 provider block/declaration 顺序）
  -> acceptedToolCalls 去重；只为允许提前执行的 callId 建一个 handle
  -> Runtime.scheduleTools([call]) / executeTools -> 现有 parallelGroups + 共享 lease
  -> handle.execution 暂存已交付结果与返回事件（可乱序完成）
  -> collectResults 按完整 blockIndex 排序后的调用序取回；索引不完整时沿用输入序
     ├─ 正常 drain：只返回已有真实结果；未提前执行的工具交原调度链
     └─ 取消 / 恢复 / 模型切换结算：按已接纳声明补齐缺失配对，不重复执行
```

- `toolCallId` 是流式 handle、结果和恢复配对的唯一键；重复 provider call 不得创建第二个执行或第二个
  tool result。执行完成顺序不代表提交顺序，`drain`、fallback 和 recovery 必须按模型调用顺序收集，事件
  指 `executeTools` 返回的事件，按同序并入 turn event 列表，不回排已经发布的准入和调度事件。
- Stop 先 abort admission/execution，再按既有有界回收规则取回已交付的真实结果。`onBatchResults`
  已交给协调器的结果即使还在写批次事件，也不得重跑或被 synthetic 覆盖；对其余未交付的调用以
  `unknown_execution_state` 或 `not_executed` 闭合。无重试记录的模型失败仍按原规则记 abandoned。
  取消返回不等于不可取消 handler 已退出，lease 仍由 executor finally 归还。
- 缺少注册项、未声明并发安全、破坏性或成功即停轮的工具一旦到达，后续工具不得通过流式单项计划越过该栅栏。由原 scheduler
  安排后续执行；显式允许并发且没有上述限制的不同资源仍可在模型流内提前执行。
- 仍按 `parallelGroups` 的组序开始和交付。[批次执行器](../../apps/zcode-cli/packages/core/src/tool/executor/batch-runner.ts)仅允许相邻的无依赖、显式安全只读、跨组资源不相交的组（scope 为 `none` 或 `network`）
  可重叠使用共享预算；旧计划缺少声明、动态换代、实际注册信息不符、交互、审批、终态、写入或
  同资源均保留原组间屏障。组内仍由同一 `executeToolBatch` 发放有限 worker 和可取消 lease，
  组号、完成事件与返回顺序不按完成快慢重排。已取消的后续组不得产生 started。
- [流式协调器](../../apps/zcode-cli/packages/core/src/runtime/methods/streaming-tool-coordinator.ts) 的单项条件更窄：模型流开启且未关闭提前执行，工具显式只读、scope 为 `none`、无需审批或交互，并通过前述栅栏。网络只读组可重叠不等于网络工具可提前执行。provider 已执行的调用不再本地执行。本项不修改模型 schema、权限决定或总工具契约。

验收覆盖：相同只读资源的冲突调用不超过 coordinator 容量；不同资源/独立 schedule 可同时在飞；第二个
调用先完成时，下一次模型请求和 turn event 列表仍按第一个、第二个的调用顺序且各自只出现一个配对；
取消后已完成调用不出现矛盾的 abandoned，排队调用生成 cancelled 结果且不调用 handler。

## 取消与背压边界

- 队列中的调用收到 abort：从资源等待队列移除，返回 `ToolCancelled` 结果，不调用 handler。
- 已拿到 lease 的调用收到 abort：lease 仍在 `finally` 释放，handler 的既有 signal 决定实际
  终止点；不能由准入器重复释放或吞掉副作用结算。
- 高水位只阻塞 admission，不阻塞已经运行的 handler；abort 仍可打断 admission waiter。
  同一 signal 的等待请求一并移除，清理监听器；已发放但尚未进入执行器的 lease 在复核时归还。
- 单调用抛出未结算异常（如事件写入失败）时，先撤本批两层排队和未提交调用，再释放槽位；
  不取消其他批次和已启动的 sibling，等待它们中属于本批的调用结算，再传播首个原始异常。
  `success: false` 是正常工具结果，不撤队、不跳过后续组。
- 前一组返回 `stopTurnAfterResult` 时，后续 `parallelGroups` 继续得到 cancelled result，保持
  每个已计划调用有结算事实；未进入 handler 的调用不投影为 started。

## 验收场景（回归源码先行）

- 工具链验收（`runtime-tool-loop.test.ts`）：同工作区、同模型的两个真实 Runtime，普通
  `parallelGroups` 先占唯一网络预算，流式只读须等待，`await_members` 能先登记等待；归还后
  读工具在流结束前执行一次，普通组顺序、各自的注册表和模型结果配对不受影响。
- scheduler 对 30 个 `Agent` 且 `concurrentSafe: true` 的调用保留一个 parallel group，不按
  总 Agent 数拆组；无依赖计划不逐项扫描剩余节点，普通只读调用仍按 `maxConcurrency` 拆组。
- 同一个 executor owner 先运行一个普通 `Read`，再从另一个调用路径提交流式 `Grep`；两者
  共享 `scope:read` 容量，观测到的 active 数不超过容量。
- workspace 写资源占用而模型预算有余时，network/read 资源仍可公平获得槽位；同一资源的 queued order 不
  被后来的请求插队。
- queued admission 在 abort 后不调用 handler，并返回 cancelled result；重复 `release()` 不
  产生负计数或额外唤醒。
- 高水位内外同 key 遵守 FIFO；另一个 key 即使在高水位外，也能在自己的槽位归还时进入。
- 组执行与模拟流式单调用重叠，抬高批次配置不能扩容；中途取消、异常清队后下一批可复用槽位。
  同批业务失败保持合法并行及后续组执行，异常拒绝仍等待在飞副作用，结果按输入顺序返回。

## 准入闭环与验收补充（2026-12-26）

```text
execute / executeSchedule 的每个 parallelGroup / executeBatch
  -> 同一 executeToolBatch：按本次请求可用的 Deferred 目标及 registry 正名规划有限 worker
  -> 每个调用申请 owner lease -> 复核 signal -> 解析实际执行 entry
  -> key 或容量改变：先归还旧 lease，再按新资源 FIFO 准入（不同时持有两个槽）
  -> Hook / 权限 / handler -> 结果结算与 handler 退出均完成 -> 归还当前 lease 一次
```

- `execute()` 等价于单元素批次，批次不再回调公开的 `execute()` 二次拿票。别名和正名不能
  分摊成多个 `tool:` 桶；包装调用仍须经过既有请求目录和校验，不因资源预判获得目标权限。
  `resolveUnregisteredTool`、`resolveForExecution` 或排队时注册表更新导致实际资源变化时，
  重排等待同样可被取消，未准入不执行 Hook、审批和 handler。
- 表中容量是上界。明确 `destructive` 或 `concurrentSafe: false` 的调用在所属共享资源上独占；
  后到的宽容量请求也必须服从尚未归还的窄 lease。混合批次不能套用同 key 第一项的宽度，
  窄请求在高水位内外排队均不得被后到的宽请求越过；撤销队首后立即重算可发放的槽位。
- turn 和 runtime 关闭信号覆盖准入和执行；批次内部失败信号只撤尚未准入的工作。取消或超时
  可沿现有流程先返回结果，不等于 handler 已退出；即使迟到的 handler 拒绝，也只释放槽位，
  不二次结算。永久不响应取消的 handler 会持续占用自己的资源，不用定时器冒充退出。
- 回归覆盖真实执行器三入口竞争、取消后 handler 延迟退出、别名批次积压、动态切槽与取消、
  混合容量的 FIFO 和高水位补位，以及共享 shutdown 时的取消清理。沿用 CLI 工具变更链路，
  不改模型 schema、协议、权限决定和 UI。

## 现有边界与未闭合项

本项仅改 CLI 工具调度执行层和流式协调器，不改 shared。`batch_start` 是组边界，不是 lease；已取消的组不发开始通知。当前
`runtime/methods/tools.ts` 在消费组边界时就回调 `onBatchStart`，因此排队中才取消的调用仍
可能被 runtime 提前投影 running。要让该投影与真实开始严格一致，需由 runtime 把回调传到
准入之后；不能跨生成器 `yield` 持有 lease（回调抛错时消费方不会继续拉取或关闭生成器）。
`streaming-tool-coordinator.accept` 同步登记所有 handle，executor 仅约束进入本层的执行和
等待区，无法单方面限制上游 handle 数。流式参数预览仍遵守
[流式工具输入背压](../performance/streaming-tool-input-backpressure.md)。不跨进程协调，不改变 provider 的模型请求限流。

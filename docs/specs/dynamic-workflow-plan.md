# CLI 动态工作流版本化共享计划

> 状态：CLI 计划命令、版本化快照、锁内准入和 workflow 回执已有源码实现（2026-12-27），遵循[中央执行合同 §4.1](./desktop-agent-evolution.md)；验收场景是回归源码要求，不是已运行结论。

## 边界与顺序

```text
CLI → FilePlanStore（工作区内唯一计划写入者）
       → 独占 .lock → 重读 planId + version → 校验 DAG/归属/迁移 → 同目录原子替换 → 解锁
       → run 准入：锁内固定任务、原子发布认领与 dispatch(id,version) → 同步交给 runner → 解锁
       → 锁外等待 runPrompt /workflow → CreateWorkflow → 现有 Workflow 执行、journal、通知与收尾
       ← DynamicWorkflowRunProgressPayload：run-started → report(关联) → report(完成) → run-settled
       → 同一写入口比较 dispatch 版本、令牌和 actor → 完成证据 / 失败 / 结果未知
```

- 当前本地 worktree 的 `.zcode/plans/<planId>.json` 只保存最新完整快照。共享的是任务定义、认领、检查点、证据与运行引用，不是模型配置、工作区授权、个人 Todo 或第二套运行状态。无远端代写、成员调度、租约超时接管、自动重试或自建执行器。运行、资源上限、取消及原 run 的 resume 仍归 Dynamic Workflow。
- 计划 ID 是跨平台安全文件名，不允许路径、设备名、`.json` 歧义或目录链接逃逸。按 ID 读取必须匹配文件内 planId。外部 JSON 只用于 create 输入及 validate/show 只读查看，不能直接执行或写回。
- 新建版本 1；每次实际迁移加一。所有写操作在同一把锁内比较安全整数版本，先拒绝旧版本，再判断同一 owner 重复 claim 的幂等读。冲突带 `operation/planId/expectedVersion/actualVersion`（锁竞争时实际版本不可知为 null）、原因及相关任务。冲突、非法检查点、非法证据和被阻塞认领都不推进版本、不修改快照。无自动合并；锁占用不猜过期，异常退出遗留锁需先确认无写者再人工清理。

## 快照与 DAG

`schema: "zcode.plan"`，`schemaVersion: 1`。计划有 `planId/version/title/objective/createdAt/updatedAt/tasks`；任务有唯一 `id`、`title`、可选 `description/evidenceRequired`、`dependsOn/status/evidence`，按状态带 `claim/checkpoint/failure/dispatch`。create 可省略 schema、时间、初始版本（或 0/1）和任务的空依赖、pending、空证据；不得导入已认领/已执行状态或伪造证据。读已有快照不修复坏字段。时间为可解析的日期时间。

- 非空图，任务及依赖 ID 不带首尾空白；拒绝重复任务、重复边、悬空边、自环和环；迭代拓扑按层、同层按文件顺序，不把环补到有效拓扑末尾。只把所有依赖 completed 或合法历史 skipped 且车道空闲的 pending 任务列为 ready；已经开始的任务也必须满足依赖。validate 输出拓扑与 ready ID，失败返回 `issues[{code,path,message}]`。
- 可选定义字段 `lane` 是计划内区分大小写、非空且无首尾空白的互斥车道名，不是隐式依赖或调度顺序。未指定则不互斥。空闲时同车道各就绪候选都可选；首个成功 CAS 后，claimed（含在途）、failed、unknown 持有车道直至完成，恢复和交接不释放。不同车道仍遵守同一个计划版本。构图、validate、claim 和 run 共用依赖及车道约束；快照双占报 `lane_conflict`。
- `amend` 要有非空 `reason` 和实际修改。白名单为 title、objective、addTasks、updateTasks、removeTaskIds；只增干净的 pending 任务、改 pending 的定义字段、删不再被引用的 pending。拒绝状态注入、非法数组、重复/交叉操作、修改非 pending 及破坏 DAG。失败不落盘。
- `pending → claimed → completed`；claim 保存 `actorId/claimedAt`。仅 owner 可写最新 `checkpoint{summary,version,recordedAt}`、fail 或 complete。`fail → failed` 保存原因、版本、时间；失败阻塞下游。`recover … confirmed-safe` 需同一 owner 先核对真实副作用并显式确认安全，恢复到 claimed，保留检查点，不启动执行。没有可靠回执的 `unknown` 和崩溃遗留的 dispatch 同样需确认原运行已停且可安全继续；不隐式重放。原 run 的续做走已有 `/dwf resume`，不是新建 run。
- 完成必须有非空、ID 唯一的证据（`id/kind/value/verified/recordedAt`，可选 `summary`），且证据形态必须与任务状态和 dispatch 一致：手工完成不得带 workflow 回执，workflow 完成只能由匹配的 dispatch 产生唯一 workflow 证据；回执的 runId、结束 sequence、完成报告 sequence 不能缺失、倒序或跨 run。`evidenceRequired` 需至少一条已核验证据。人工 `note/command` 只能作为未核验记录，不执行外来命令；`file` 必须是工作区内可读普通文件；手填 workflow 或自报已核验的文本不能冒充回执。工作流证据仅由执行桥写入。保留原 owner，完成后不得改写。

- 交接沿用 checkpoint，原参数仍只保存进度。末尾可选 `nextActorId`：仅当前空闲 owner 可把非空进度与认领一次性交给另一人；同版保存 `checkpoint.fromActorId` 与新 `claim`。交接不清依赖、不复制权限，不允许原 owner 续写，在途、失败、未知或终态均不可交接。新 owner 再写检查点时替换旧检查点。
- 新完成记录 `completedVersion`，手工和工作流共用。旧 v1 快照可省略，工作流可从 dispatch 推得完成版。已知版本的前驱完成必须早于后继的检查点、派发、失败或完成；不能用后来改版掩盖倒序。文件证据校验真实路径及打开的普通文件，不接受计划目录自身的快照、锁和临时文件。下游提交携带直接前驱的状态、完成版、证据与交接摘要，不含无关车道或后续任务的上下文。

## CLI 契约

```text
zcode plan create <plan.json>
zcode plan validate <planId|path>
zcode plan show <planId|path>
zcode plan claim <planId> <taskId> <actorId> <expectedVersion>
zcode plan checkpoint <planId> <taskId> <actorId> <expectedVersion> <summary> [<nextActorId>]
zcode plan fail <planId> <taskId> <actorId> <expectedVersion> <reason>
zcode plan recover <planId> <taskId> <actorId> <expectedVersion> confirmed-safe
zcode plan complete <planId> <taskId> <actorId> <expectedVersion> <evidence.json>
zcode plan amend <planId> <patch.json> <expectedVersion> <actorId>
zcode plan run <planId> [<taskId> <actorId> <expectedVersion>] --workflow-mode onDemand
```

支持 `--json`。只有 `plan run` 启动时准备与独立 `--prompt` 相同的内置和个人 Provider 配置，并沿用现有 workflow mode 门禁（默认 disabled，另可 alwaysOn）、会话、权限、等待与取消；Provider 准备不适用于 `plan show`、`plan validate` 或其他只读/管理操作，也不因 `help`/`--help` 触发。runner 缺席或 disabled 不改计划。简写只在恰有一个 ready 任务时以 `workflow` 身份使用所读版本准入；显式形式指明一个 ready 或同 actor 已领取的任务。一个调用只提交这一个任务，不遍历执行后续节点；输入内联该版目标、任务定义、依赖和最近检查点，不让引擎重读变化中的计划文件。

- 每次派发生成唯一 dispatch ID；在途时拒绝重复派发和人工完成。按同一 runId 的单调 journal sequence 关联 `run-started`、`report` 的 `item.{dispatchId,phase}`（先 `started`，成功后 `completed`）和最终 `run-settled`。不采用合成、截断、其他 run、旧序号或重复终态。只有匹配的完成报告及 completed 结算才写 `workflow` 证据，保留 runId 和序号。已关联的 stopped/errored 记失败和服务端 resumable；无有效终态、只有模型回复/退出码、缺完成报告或中断记 unknown，禁止自动重跑。版本已变则拒绝迟到结果，不改新快照；冲突响应保留派发令牌与已关联的 runId，供 owner 核对。
- `plan run` 独占文本/JSON 结果输出，`runPrompt` 只转进度；非成功终态非零，保留 runner 非零码。不把进程退出码或单独 runId 当作启动、完成证明。

## 并发与恢复边界

```text
锁内：taskAvailable(当前图) → 固定目标车道及直接前驱 → 原子替换 → 调用 runner 取得 Promise
锁外：等待该 Promise → 封存单一 run + 调用身份 + 递增序号 → 原锁 CAS 回执
```

- 同车道被其他任务占用时，claim/run 返回 `not_claimable`，不是先写成双占再报坏快照；自己的空闲认领可派发。证据的字面地址和物理地址均不能落入 `.zcode/plans`，打开后仍须核实普通文件。前驱按依赖顺序投影，不复制其他任务的定义、认领或权限。
- 回执先确定真实启动代。重复启动、同一令牌在不同 run 关联、已结算后重用 run、报告自带的 runId 或工具调用身份冲突，都不能拼接成成功。成功结算与 stopReason、supersededBy、error 或可恢复失败标记互斥。无关 run 不干扰，原 run 的首个有效终态不被重复终态改判。

- 写入者在首次异步操作前固定请求（包括任务 ID、补丁、证据与检查点）；锁内版本检查先于 owner 幂等判断。派发和结算各需一个安全整数版本，余量不足时不准入。任务图的构建与快照验证共用结构检查，有环的图即使另有独立根也不交出部分 ready 列表。
- runner 在 started 后中断时，只保留已提交的检查点和已关联的 runId，不以半条进度替换交接内容。重开后仅同一 owner 可按新版本 confirmed-safe 恢复；无论是否已经交接，恢复都不执行、不变更检查点版本。旧版写入或回执不得复活旧 owner。
- `checkpoint.version` 必须早于本次派发、失败或完成；在途不接受手工更新。失败或未知回执的 `failure.version` 必须紧接对应派发版。不同任务不得复用 dispatch ID，工作流证据 ID 必须等于派发 ID。恢复保留最近检查点，不把旧派发的迟到回执用于新派发。
- journal 的首条 `run-started` 序号可为 **0**（`dwf_event` 按 run 从 0 分配），不偏移、不重编号。后续报告和终态必须严格递增且属于同一 run；若载荷或报告也带 runId，必须一致。已提供的 toolCallId 不可换代。已终止或重启的 run 不能借旧进度重新关联，多个 run 争用同一令牌、被取代或自相矛盾的成功终态不能签发完成证据。runner 结束即封存观察结果，晚到回调无效。
- 计划文件原子替换是派发提交点。提交前准备好独立的 runner 入参；写入失败不调用。替换成功后仍在写锁内同步调用 runner 一次，绝不在锁内等待其 Promise。若调用抛错或返回非零，已确认的真实终态仍然有效；没有则未知。结算还须匹配准入快照，不能把同版替换过的任务写成成功。结算锁冲突、版本冲突、快照损坏、写回或解锁异常均不重派；无法确认写回时输出 `settlement_unconfirmed` 与派发、已关联 run 和版本，提示先重读并核实副作用。

```text
owner A: claim(v1) → checkpoint(v2) → run(v3) → dispatch D1(v4) ──迟到 settle(v4) → 冲突
owner A: 核实安全 → recover(v4) → 新派发 D2(v6，携 v3 检查点) → settle(v6) → v7 解锁后继
其他写者: 旧版请求 → version_conflict；同版占锁竞争 → lock_unavailable；在途改写 → task_conflict
```

## 7. 终态结算与调度异常屏障（2026-12-27）

- `WorkflowEngine` 是 run 终态唯一所有者。`complete`、`stop`、`fail` 先以 first-wins 原子封住准入，再按同一批快照清理在飞和已准入未派发的 ask，最后依次写 run 终态、发送 `run-settled`、释放 driver 资源并兑现 `settled`；迟到的 submit、turn、失败、session 回调不能重开节点或改写新 run。
- 失败 run 仍必须为每个已准入节点发出一次 `node-settled { outcome: "cancelled" }`，但 journal 节点保留准入时的 `running` 记录，run 结算仍保存原始 `failure`；`cancelAsk` 只针对已经发出 `startAsk` 的节点。取消、完成和失败都不得因单项 cancel 或观察者抛错而截断其余节点、Promise 或 run 终态；清理错误在所有事实提交后以聚合错误交给调用方。
- `node-dispatched` 的落库/观察回调发生在 `startAsk` 前。回调同步停止或抛错时不得启动 driver；节点必须走唯一失败/取消结算，归还 actor 串行槽和 run 并发槽，且不得留下未处理的异步 rejection。`startAsk` 同步抛错同样只能结算一次，后续迟到回报必须无效。
- 节点结算的 journal 写入、事件扇出和 Promise 交接必须以同一执行身份为界；任何一步失败都不能让 `liveNodes`、`actor.current` 或 `activeAsks` 永久占用。终态记录以首次结算为准，重复回报只读无副作用。
- `setMaxConcurrency` 先持久化安全整数，再替换调度器读取的 cap 并记事件；持久化失败时内存额度和事件均不改变，可由同一调用方重试。provider key 的模型请求 ticket 仍由 driver/admission 层拥有，workflow scheduler 只拥有 run 级 ask 上限。
- 同进程恢复已结算的 run：命令与工具入口 → `trackBackgroundTask` → registry 重臂 → 新终态只通知一次。清除旧结算和通知认领，保留原 `parentToolCallId` 和 `startedAt` 的毫秒值。日期由 registry 按值保存，每次读取返回独立 `Date`；修改传入或读出的日期都不能改写该时间锚点。

## 验收场景（CLI 回归源码）

1. 非法图、状态与字段给稳定诊断；逆序宽图和深链拓扑确定、无栈溢出。非法输入不落盘，读取不改版本。
2. 两个独立 store 同版竞争只有一个成功；旧版同人重试、非 owner、锁占用、改已认领节点、重复或注入式 patch 均拒绝且原快照不变。
3. 跨 store 重读 checkpoint、失败阻塞、确认恢复后完成才解锁下游；空、重复、伪造、工作区外或不可读证据被拒。
4. run 消费准入版、等待期间不持锁；真实进度关联成功、失败、重复与迟到、无回执、启动异常、并发改版、未知后防重放均有回归。文本与 JSON 只输出一个结论，不伪造运行成功。
5. 同车道同版抢占唯一胜出，异车道可独立认领；失败、交接、恢复均不提前释放。交接和完成竞争只有一次提交，旧 owner 或旧版本不能写。校验拒绝双占、倒序证据和检查点，后继提交只看到已交付依赖。
6. 派发提交与 runner 同步调用之间不能插入 recover。runner 挂起仍可改版；同版偷换、结算锁竞争、损坏快照、异常退出与跨代 journal 均不冒充成功。真实终态后 runner 抛错仍保留证据和非零码。

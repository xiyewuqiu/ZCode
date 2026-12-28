# Agent Team Runtime：唯一事实源与收尾合同

> **状态**：当前实现合同（C6）
>
> 本规格只描述 CLI Core 的 Agent Team、版本化计划、等待/通知时序以及它们与 Workflow 并发和文件冲突的边界。它不新增协议字段、存储表、控制队列或 UI 状态镜像。

## 1. 范围与唯一事实源

```text
父 Runtime / child Runtime
  └─ RuntimeTaskRegistry（每个 Runtime 一份，唯一任务事实源）
       ├─ registration token / execution generation
       ├─ RuntimeTaskSnapshot 与 WorkClaim
       ├─ terminal/background waiter
       └─ changed listener
            └─ RuntimeAgentTeam（只读投影）
                 ├─ members / tasks / conflicts
                 └─ VersionedPlan（从同批 registry 登记派生）

Workflow / WorkflowConcurrencyGovernor ── 唯一模型请求并发预算与调度所有者
FileTouchIndex / FileTouchExchange ───── 唯一实际文件读写冲突所有者
```

| 事实 | 唯一所有者 | Agent Team 的职责 |
| --- | --- | --- |
| Agent/Bash/Workflow/MCP 任务、执行代、终态、输出和 waiter | `RuntimeTaskRegistry` | 只读取、按当前协调者作用域投影 |
| 成员关系、父子归属、冲突和终态证据 | registry 登记 + child registry | `RuntimeAgentTeam` 派生只读快照，不保存 roster |
| 文件声明与依赖 | registry registration 内的 `WorkClaim` | `VersionedPlan` 只读派生；`assignWork` 原登记更新 |
| Workflow 模型请求并发、provider 桶、run 上界 | `WorkflowConcurrencyGovernor` / Workflow Scheduler | Agent Team 不调度、不建预算、不复制队列 |
| 已发生的文件读写、跨进程冲突告警 | `FileTouchIndex` / `FileTouchExchange` | Agent Team 不接管、不复制冲突表 |
| 父命令通知、终态事件和持久消息 | 既有 runner / CommandInbox / session event owner | Team 只观察结果，不另建通知账本 |

禁止创建第二份成员表、计划表、结果账本、等待缓存、调度队列或跨进程冲突表。历史恢复只产生只读 `source: "history"` 投影，不回灌 registry，也不获得执行权。

## 2. 协调者作用域与登记代

每个 Agent Team 由父 Runtime 的下列作用域唯一确定：

- `sessionId`；
- `branchGeneration`；
- `workspaceIdentity?.trim() || workspacePath`；
- 可选的 `remoteSessionId`。

父 runner 通过 `RuntimeTaskRegistry.register` 登记 `local_agent`。登记时固定 `registration` token、`executionId`、父子 session、agent/profile、分支代和 trace 的必要身份。新执行必须通过 `register` 换代；普通 `update` 不能改写执行身份、父子关系、分支、profile 或开始时间。

所有异步回调、child runtime 事件、`SendMessage`、park/unpark、停止和报告收尾都必须重新核对：

```text
coordinator scope + taskId + agentId + childSessionId + executionId + registration token
```

旧代的 token、child registry、sink、取消、报告写权或事件不能命中新登记。删除后即使 taskId、agentId、executionId 等业务字段重用，旧句柄仍然失效。续接产生新 `executionId` 和新控制凭据，不继承旧消息入口、旧终态或旧通知；准备失败只允许 runner 经 registry 验证的紧邻冷热续接原件回滚。

```text
AT04 登记换代 → registry 释放旧 waiter → 前台 run 可先拒绝
              → 旧 child 在入队点复核失败 → 返回失败回执 → child 排空并释放占用
热续接登记 → standalone 持有 child，拒绝占用 → 恢复原终态事实，换发登记 token
```

- AT04 分别核验前台结果和 child 回执，不能用前台拒绝推断 child 已排空。原登记有效时只入队一次；换代后旧回信不得入队、假报成功或重新登记覆盖后继。
- standalone 拒绝热续接时原错上抛，不再次运行模型或释放他人的占用。任务全部业务字段（含执行 ID、时间、报告）不变；registry 的私有登记 symbol 必须更新，旧凭据不可复用。
- 借用同一 Hook runner 的各 runtime 只用本实例的规范 `SessionId` 读取邮箱并原样投影正文；关闭旧实例不再读取其邮箱，也不影响当前实例和原有 Hook。

## 3. Agent Team 投影

`RuntimeAgentTeam` 是父 Runtime 的只读协作投影：

- `snapshot()` 同步读取当前 registry 与当前有效 child registry；
- `recoverSnapshot()` 只读取父活动分支已索引的 transcript/output metadata，并在读前后复核父作用域、索引对象和 registry；
- `reader` 只暴露 `snapshot`/`recoverSnapshot`，不暴露端口、registry、可执行 child 句柄或写方法；
- 错父、旧分支、错 workspace/remote、无 child、冷恢复占位、child registry 多重认领和 member/execution collision 均 fail-closed；
- `conflicts` 只描述任务 ID 与原因，不以枚举顺序选赢家；
- `terminalEvidence` 只接受真实 registry 终态或已验证 metadata 终态。`running`、`parked`、`lost`、缺失证据和冲突都不能证明成功。

`version` 是本次可见 Team 事实的内容标识，不是时间戳、revision、控制凭据或 Workflow 版本。相同事实重复读取保持稳定；作用域、成员、任务归属、执行代、证据、冲突或历史完整性变化会使旧版本失配。调用方传入旧版本时必须返回 `AGENT_TEAM_VERSION_CONFLICT`，不得写回或自动重试。

## 4. 版本化计划

`RuntimeAgentTeam.snapshot().plan` 是同一次 registry 读取的只读派生：

```text
registry registration + 当前 WorkClaim
  → projectPlan(snapshot, entries)
  → VersionedPlan { teamVersion, version, tasks, complete }
```

- `teamVersion` 等于生成该计划的 Team snapshot version；
- `version` 绑定 Team version、任务真实登记代、文件声明和依赖代；相同字段删除重登也必须使旧计划失效；
- 文件声明只来自 `WorkClaim.files`，依赖只来自 `WorkClaim.dependsOn`；禁止从 prompt、Todo、报告路径、模型文本或 Workflow 状态推断；
- 计划声明写入口只有 `RuntimeAgentTeam.assignWork(execution, expectedVersion, input)`；它校验活跃原登记、expected version、成员冲突、文件占用、未知依赖、自依赖和环形依赖，再用原 registration generation 更新 registry；
- 该更新是同步 CAS。更新期间若登记被替换、失去活跃资格或写回 claim 不再等于本次 claim，必须失败，不得覆盖后继执行；
- 文件路径统一把 `\\` 归一为 `/`，拒绝空值、NUL、绝对路径、UNC、drive-relative 路径、`.`、`..` 和 `..` 越界；Windows 冲突键大小写不敏感；
- 同一协调者作用域内，同一文件最多由一个 `running` 成员持有。`parked` 仍是 running，继续持有文件且不能解除依赖；终态释放活持有权，但计划快照可保留该代的声明与结果证据；
- 依赖绑定具体 `taskId + executionId + generation`。原代成功证据且所有前置依赖已完成时才标记 `completed`；失联、失败、冲突、旧代、换代或无证据为 `blocked`/`stale`，不能借同名成员解锁；
- `plan.complete` 只有 Team completion evidence 为 completed、所有委派证据真实成功且所有依赖无阻塞时才为 true。协调者工作、child 工作、文件路径、Todo 或 Workflow 结果不能补成功证据。

计划声明是协作所有权，不是文件系统锁，也不替代实际文件冲突检测。

## 5. Workflow 并发与 Agent Team 的边界

Workflow 模型请求的并发预算由现有 `WorkflowConcurrencyGovernor` 按 provider/model key 分桶，Workflow Scheduler 按 actor/run 的 FIFO、seat、retry 和 run 上界调度。主代理、Workflow run 和父会话 subagent 使用既有 admission 端口；每次模型请求尝试独立 acquire/release，退避期间不占槽。

Agent Team 不：

- 创建成员级 scheduler 或 accepted queue；
- 复制 Workflow run、provider 桶、`max_concurrency` 或 retry budget；
- 依据 Team plan 的文件/依赖状态自行派发模型调用；
- 把 child task 数量当作模型并发预算。

Team plan 只描述真实登记关系和阻塞事实；实际执行是否获得模型槽位仍由 Workflow/Runtime 既有 owner 决定。

### 5.1 S2-2 复核边界

本轮只复核并维护上述单一所有者边界：Agent Team 不新增 scheduler、accepted queue、lease、成员表、缓存或跨进程冲突表；版本化计划、await waiter、Workflow 并发和 FileTouch 观测继续分别由现有 registry、Workflow owner 与 FileTouch owner 持有。若 Team 需要展示这些事实，只能在同一次现有 owner 读取中派生只读投影，不得把投影回灌为控制状态。

## 6. await 与终态通知时序

`await_members` 只观察调用开始时首次绑定的 registry 登记代：未知 ID 不创建任务；重复 ID 去重；`background` 只返回当前快照，不注册 waiter、不修改 `notified`、不创建通知。

`wait` 复用 `RuntimeTaskRegistry.waitForTerminal` 的内部 waiter：

```text
await_members 读取 task + registration + execution
  → 非终态调用 registry.waitForTerminal(signal, activeBranchOnly)
  → runner 认领同一 taskId + executionId + registration 的报告写权
  → 可选读取 Todo
  → 写 output/task/metadata artifact 并回读可交付报告
  → 同步提交 registry 终态（publish 清理 sink/parked/activity）
  → 同一同步收尾段尝试父命令队列通知并标记 notified
  → 之后再发 BackgroundTaskCompleted/SubagentStopped 等终态事件
  → waiter/订阅者的 continuation 只能看到已提交终态
```

终态提交与父通知入队之间不得 `await`，不得把文件写入、通知正文或 waiter 复制到另一张表。每个异步边界都必须重新核对 registration、execution、branch 和 active branch。通知失败不复活旧任务、不把后继执行当成旧任务、不把明确失败伪装成成功；waiter 只由 registry 的 `register`/`update`/`remove`/branch 结算或 abort 释放。

非超时错误、外部取消、跨进程交接失败或终态交接失败必须撤销同批等待并抛出；只有内部 timeout 才返回 partial + `timedOut=true`，并且只刷新尚未交接且仍同代的成员。终态报告缺失时，结果仍以 registry 的真实 `output`/`resultText`/`error` 为准，不把旧路径借给新登记。

### 6.1 并行成员的取消、审批和报告认领

```text
成员 A/B 各自的原登记 → child 请求审批 → 父 broker 按 requestId 登记
  A 停止或换代 → 原 A 的等待和应答认领失效；B 的请求仍可单独应答
  登记回调同步抛错 → broker 清理该请求并返回原错 → 同一 requestId 可重新登记
原 A 认领报告 → 等待 Todo / 文件 → 同号删除重登 → 旧完成或失败不得提交，新登记仍可收消息和停止
```

审批沿用原执行的 `watchExecution` 和 broker 的取消信号，原样传递响应 Promise 及 `registered`，不得借父会话或同号后继的权限代答。报告写权归属原 registration；复制 running 快照的私有标记不授予新登记写权，也不得阻塞其控制入口。正常同代认领仍优先于迟到的 Stop。

## 7. 跨进程文件冲突边界

`FileTouchIndex` 只登记已经发生且经过 runtime 权限/工作区校验的读证据与文件 mutation；`FileTouchExchange` 只发布不可变、有限的 path key/range/来源元数据。它们负责：

- 同一 workspace binding 下的读证据失效；
- 后发生的写×写区间冲突；
- 跨进程短期广播、TTL、补扫和 steer/task notification 投递；
- 旧 session/turn/target/registration 的迟到回执拒绝。

Agent Team `WorkClaim.files` 不写入 FileTouch 索引，也不从 FileTouch 冲突表派生成员或计划。计划声明冲突与实际文件冲突是两种不同事实：前者阻止逻辑再分配，后者要求既有 FileTouch 告警/re-read；任何一方都不能扩充另一方的写权限。跨进程只传有限不可变冲突元数据，不传成员表、计划、正文或结果账本。

## 8. 关闭、硬退出与多端边界

关闭时先让既有 runner/child owner 完成停止和清理；随后只把仍属于原 coordinator、原 branch、原 registration 的残留 running 成员收敛为 `lost`。不触碰其他会话、非 Agent 工作或替代代，保留原始 close error 和可重试入口。硬退出重启时，历史 running/parked 只能是 lost；历史 terminal 只能提供 metadata 证据；历史恢复不发送消息、不启动任务、不补写 registry。

桌面 continuous 表面继续观察当前 owner/sequence；Web/Mobile replayable 表面只按当前 attachment/代读取和补帧。两类表面不共享 ACK，不互相代答，不重放未确认输入、审批、文件写或其它外部副作用。Team snapshot 不是 owner/lease，也不能授予远端写权。

## 9. 验收场景

- **AT01–AT06**：父子登记、错父/旧分支、冷恢复、V4 seed、移除与关闭只反映 registry 真实事实；历史无执行权。
  - AT01–03：只从同父、同分支和同工作区的登记或已校验历史派生目录。冷续接拒绝父子相同及已知非法时间；运行中断的历史展示为 lost，不能据此投递。
  - AT04：前台就绪后、挂后台 waiter 前仍核对原登记；移除或关闭已撤销原登记时不得等待同号后继。消息送达回执跨过换代或切分支时不得报告新代成功，也不猜测旧消息一定未投递。
  - AT05–06：`目录 → seed 替换展示并清除旧 stopControl → 同一投影重算 → 新 live spawn 才能授予控制`。team 仅在协调者和任务匹配时保留；无时间线行的有效 running 成员在 parked 重算时保留，明确删除或撤销来源才移除。旧执行、已撤销 child、终态后的消息不能追加文本或改写归属。
- **AT07–AT12**：版本稳定与冲突、member/child registry collision、恢复期间替换/删除、无效历史和作用域变化均 fail-closed。
- **AT13–AT18**：旧登记 waiter、park/unpark、终态能力清理、回滚原件、同名换代、非法时间和 stale patch 不污染后继。
  - AT13–14：`park 区间 → unpark → 再 park → 移除/换代或提交终态`。前两次切换不结算 terminal waiter；只允许当前区间的中间通知，不占用终态 notified。移除释放两类旧等待；终态通知入队期间同号重登，不标记后继。
  - AT15–17：准备回滚仅认紧邻原件并更换 token；删除后展开旧 running 快照重登时，旧 sink、parked、进度和通知结果不是新登记的输入。显式交给后继的新 sink 仍可用，旧 patch 不得覆盖它。工作区与远端身份仍按登记时的作用域判定。
  - AT18：时间为非负且可表示的整数毫秒，结束不早于开始；非法登记时间不提供成功证据。缺省的历史时间与已提供的非法时间不可混用。
- **AT19–AT20**：owner close 抛错只收敛原代残留。即使拒绝原因为 `undefined`，本次关闭也必须保留该拒绝；若清理同时失败，聚合错误首项仍为原拒绝原因。重试必须复用首次关闭捕获的原登记执行身份，不能把同号新登记传给 owner 的停止入口或收敛为 `lost`。硬退出把历史 running/parked 标为 lost，不伪造成功。
- **AT21–AT22**：同步发布重入、迟到取消/完成、Windows 冷恢复路径和原件校验不跨代。
- **AT23–AT24**：文件/依赖声明版本化、Windows 大小写冲突、parked 持有、失败释放、依赖 stale、旧 claim 不能覆盖新 claim，准备失败只允许原件回滚。
- **等待/通知**：已终态不注册 waiter；同批共享 timeout；背景模式不增加 open-set；registry remove/换代释放旧 waiter；报告写完后通知和终态事件只认原 execution。
- **文件冲突**：FileTouch 的本机与跨进程告警继续走同一 runtime 入口；Agent Team 不出现第二冲突索引，权限/连接/turn 变化后旧告警不确认新代。

对应现有回归源码为 `apps/zcode-cli/packages/core/tests/agent-team.test.ts`、`apps/zcode-cli/packages/bootstrap/tests/agent-team-v4.test.ts`、`apps/zcode-cli/packages/core/tests/await-members-tool.test.ts` 和 `apps/zcode-cli/packages/core/tests/file-touch-{conflict,exchange,settlement}.test.ts`；本次按任务约束不执行这些测试。

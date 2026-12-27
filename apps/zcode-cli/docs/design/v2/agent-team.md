# Agent Team：父 Runtime 的只读协作视图

对应 [桌面 Agent 平台演进 §4.1](../../../../../docs/specs/desktop-agent-evolution.md#41-中央执行与多端接入的验收合同目标非验证记录) 和 [Subagent](./tool/07-subagent.md) 的启动、SendMessage 与 RespondToCoordinator 约定。此处的 Team 是服务端已经派生的本地子代理关系，不是新增 `team_name`、跨会话邮箱、UI 分组或模型套餐。只扩充 V4 子代理展示，不新增控制协议、存储、轮询或调度队列。

## 所有者和读取

```text
父 Runtime（workspaceIdentity || workspacePath、remoteSessionId、sessionId、branchGeneration）
  → runner 注册 local_agent(taskId = agentId, childSessionId, executionId)
  → RuntimeTaskRegistry → RuntimeAgentTeam → 父子交互来源 / 活执行校验 / snapshot()
                         ↑                ↑
      已持有的 child Runtime 的任务登记表    recoverSnapshot() 显式读取父 transcript 指向的运行元数据
  → runner 结算、移除或以新 executionId 续接 → 下一次读取立即反映，不写回 Team
```

- `getRuntimeAgentTeam(runtime)` 暴露默认子代理端口的只读快照能力；禁用或外部替代端口不假冒默认团队。协调者是该运行实例的父会话，不按目录、trace、名称、历史 parent 链或进程全局 ID 搜索。工作区身份按既有解析器取非空值，缺省退回绑定路径；远端连接独立传递。服务入口仍负责 owner/lease，快照不是控制凭证。
- `snapshot()` 同步读取当前分支。`members` 每项载明父子关系、委派任务、父工具调用与 turn（有记录时）、执行身份、运行/终态、是否后台、parked、等待审批及来源。只收本人登记的 `local_agent`，排除错父、无子会话、自指、键不匹配、旧分支及冷恢复占位。终态保留至移除或替换；恢复同一成员不累加。`tasks` 以登记会话和任务 ID 定位：委派任务归成员，父会话其他工作归协调者，匹配当前执行的子 Runtime 内工作归对应成员。子 Runtime 关闭后不另存子任务副本。Bash、Workflow 和 MCP 不变成成员，个人 Todo 不参与认领或完成。快照不携带可变句柄、正文、工具参数、路径产物、权限或 trace 内容。
- `recoverSnapshot()` 只为本会话 transcript 已索引且没有当代任务的成员读既有 `metadata.json`；校验 agent、父子和 profile，缺失/不匹配标记历史不完整。旧 `running`/`parked` 只能是 `lost`，`stopped` 对应 `killed`。历史没有执行权，不回灌 registry、不启动任务、不重放副作用。读完同步重取 registry，期间新登记优先，换分支、工作区、连接或 transcript 则拒绝旧读。显式 SendMessage 的冷恢复仍走 runner，重建成功只认新登记；失败写回的占位不是活执行。
- 启动和续接必须属于当前协调者。child 对外交互和父工具镜像从实际登记的成员取关系；响应入队、消息交付和事件镜像前重查父、子、分支及 executionId，不能凭旧 child 句柄把结果送进同 ID 的新执行。响应只走原同步 enqueue → CommandInbox，失效应明确失败。子 Runtime 原始事件的账本、关闭清理和 runner 终态认领时序不变。桌面连续流和远端重放的传输层不在本改动范围。

## 同一版本的归属和终态证据

```text
父作用域 + transcript 键值副本 → 串行读取已有 metadata → 复核作用域、索引对象及全部键值
  → 同步重取当前父登记，消解成员冲突 → 匹配 child 执行及其分支 → 归属、终态证据、冲突
  → 只读内容版本 → 比对调用方期望版本（不相符拒绝，不写回、不重试）
```

- Core `snapshot(preloaded?, expectedVersion?)` / `recoverSnapshot(expectedVersion?)` 返回 `version`，它是本次可见事实的内容标识，不是时间戳、递增序号、控制凭证、V4 revision 或 Workflow 计划版本。只与同一读取方式下的版本比较；相同事实重复读不变，协调者作用域、执行、归属、状态、证据或完整性变化使旧版本失配。冲突错误 `AGENT_TEAM_VERSION_CONFLICT` 携带 `expectedVersion`、`actualVersion`。不另存团队表，不用 Todo 或模型文本补计划依赖、认领或验证结果。
- `tasks` 的登记会话、登记分支、taskId 与可用的工作自身 executionId 定位工作；成员 owner 上的 executionId 是委派执行，不能拿它替代子工作自己的身份。`terminalEvidence` 仅说明该版本的实际结算来源（`registry` / `metadata`）、结算状态和有记录时的完成时间；`running`、parked、`lost` 不证明完成。终态不接受同一执行的迟到改判或复活，允许通知标记更新和 runner 另起执行。新执行不继承旧证据。
- 同一父和分支内不同登记抢占同一 child 或 execution 时双方均不授权、不计数；历史不覆盖有效登记，也不能借异类、旧分支或不匹配的失败占位冒认。历史自身重复认领 child 时不以遍历顺序取胜。`conflicts` 仅给任务 ID 和原因；缺失、冲突或时间倒置的历史使 `historyComplete=false`。恢复期间跳过的登记若已撤销，不拿旧记录填空。重复枚举同一 child 登记表只算一次，同一执行对应不同登记表时不混算。
- 生命周期证据必须与事件身份、父子、任务、执行、分支（若有）及登记状态相符。停止只认已结算的同状态执行（registry `killed` 对应事件 `stopped`）。旧事件重新装饰时不得留下旧事实。版本、冲突、证据只在 Core 内使用；V4 摘要仍严格限于下列五项。

## 成员代际、完成快照与冷恢复边界

```text
父 Runtime → 捕获协调者作用域 + agentId / childSessionId / executionId
           → 异步准备 → 复验 → 就绪 / 回传 / park / 关联 child 登记表
父 transcript 索引 ∩ 持久父会话的活动分支 Agent part
           → 核对 outputFile、metadata、持久 child 归属 → 复验索引和期间变动 → 同一快照
快照.tasks 中的委派结算 → completionEvidence（与快照同一 version）
```

- 默认端口只持有一个 `RuntimeAgentTeam`。对外读取对象固定且只暴露快照方法；不返回端口、登记表或可执行的 child 句柄。成员 `branchGeneration` 是父分支代，活成员再由 executionId 区分同一分支的续接；子任务自身的分支代和执行号独立。保留的清理句柄带上原协调者作用域和 agentId，不能凭同名 child 与执行号跨父、跨连接或跨分支认领工作。异步准备、就绪、park 和回传沿用捕获的代际，失效后不再向新成员写入。
- `completionEvidence` 是同版本、只读的**委派结算摘要**，按实际委派的 `terminalEvidence` 计 `completed`、`unsuccessful`，另计 `running`（含 parked）和 `lost`。`status` 优先顺序为：冲突、历史缺口或失联 → `incomplete`，无成员 → `empty`，尚有在跑 → `running`，全部已结算但有非成功 → `unsuccessful`，其余才是 `completed`。只说明本次读取可见的成员，不把协调者工作、子任务、报告路径、个人 Todo 或 Workflow 计划当作委派成功证明。逐项证据仍在原 `tasks`，不复制另一套结果表。使用前按同一读取方式传回 `completionEvidence.version` 复核。
- 父 Runtime 为 SendMessage 保存的输出索引也覆盖已回退分支，不能单独证明活动成员。默认端口仅在显式历史恢复时读取父会话活动分支，保留 compact 之前仍在分支内的记录，排除已回退记录。索引路径、结构化 child、元数据、持久 child 的 ID、父 ID、任务种类、删除态与已记录的工作区身份必须相符；不以当前目录猜测。重复冲突或无从核实的活动记录标为历史缺口。目录预读仍复用已验证的候选，不附加存储读取。恢复期间同 ID 新登记又移除，也不能让过期文件结算重新成为事实；订阅只在本次读取期间存在，最终有效登记优先，异常时同样释放。

## 登记代与历史锚点

```text
协调者 → Registry 登记时固定工作区 / 连接 / 会话 / 分支与执行代
  → 本代 update → 终态撤销 sink、park、activity → 唤醒本代等待者 → 通知订阅者
  → 新代 register → 释放旧等待、清空旧代结果与能力 → 发布新登记
  → 续接准备失败 → runner 只可还原紧邻的原终态或该次冷恢复占位
重启 → 父活动分支的已结算 Agent 工具锚点 ∩ 输出索引 → metadata → 持久 child → 同步复核登记
```

- 默认 Registry 在登记时而非读取时绑定协调者。换工作区或远端连接不得借用旧登记、旧 child 表或裸 ID 操作旧成员；移除后即便业务 ID 全部复用，原执行句柄也不再有效。分支、父子、成员和 profile 不能靠改执行号偷换。回调不能经 `update` 改代；已退役执行的重复登记不能覆盖当前执行。新执行既不继承旧消息入口也不继承旧结算、取消和通知。原地 unpark 不换代。只保留登记本身所需的代际标记，移除即释放；不建第二份成员表或结果账本。
- 持久身份按 `workspaceID?.trim() || path || directory` 比较，显式身份优先，路径是绑定路径而非当前 cwd。父子各自验证，目录复用同一判据。历史仅接受父 assistant 的已结算 Agent part（含同步失败），保留有记录的 parent turn 和工具锚点；有结构化归属但冲突、缺索引或未结算的活动记录是缺口，已回退的记录不因残留登记而成为缺口。重启读不授予执行权，`SendMessage` 仍由 runner 处理。事件有 turn 时须与登记一致；事件复制只允许补传输字段，不可改写原 turn。
- `tasks[].startedAt` 为可用的登记起始毫秒，使没有 executionId 的同名工作换代也能让旧版本失效。异常或倒置的登记时间不得生成结算证据；对应快照显式 `incomplete`。登记后改写传入的日期、trace 或活动对象不能篡改事实。失效的旧 child 清理句柄不参与当前登记表冲突判断。上述内容不扩充 V4 `team`。

## 登记凭据与团队计划

```text
runner → register(running, 原终态或冷读原件) → 固定登记凭据 → 同步发布 → 返回原凭据
       → captureExecution 校验原凭据 → 同一登记的 park / 回传 / 结算
       → 准备失败：仅当前准备代可交回原件 → 还原登记前的事实，不借路径文本认代
Registry 登记 + 当前作用域 → snapshot().plan → 协调者按 plan.version 声明文件与依赖
                         → 原登记原子更新 → 下一版归属 / 阻塞原因 / 完成证据
```

- 原登记凭据只在进程内存在；普通更新、park/unpark 不换凭据，删除后重登即使业务字段全同也不能重新捕获旧委派、完成旧回调、传播旧事件或承接其计划。同步发布期间被撤销时，返回的是最初登记凭据，不是订阅者创建的新凭据。冷恢复接受 runner 核实的原历史对象，保留原始输出索引、终态和通知事实；Windows 重拼路径时分隔符不同不代表换代。副本、非本次来源、跨父子/分支/连接、已停止或已替换的准备代都不能回滚。
- Core 快照的 `plan: VersionedPlan` 为同批登记的只读派生，只记录委派，不建立额外调度队列。`teamVersion` 对应同次读取的内容版；`version` 另绑定真实登记代、工作区内文件声明和依赖代，内容相同的删除重登也使旧计划失效。历史无活认领权；没有声明就保持空，不从提示词、报告路径、Todo 或 Workflow 猜测。只在服务内部由 `RuntimeAgentTeam.assignWork(执行句柄, 期望计划版, 声明)` 整体替换该成员的声明，拒绝过期版、非活执行、冲突文件、缺失、自指或环形依赖。只读入口及 V4 展示不增加写权限。
- 文件使用规范化工作区相对路径，不能跨根；同作用域同一文件同时至多一个活持有者。这是协作声明，不是文件系统锁。parked 仍属 running，持有文件、不能满足依赖；终态释放持有权，保留本次声明和结果。依赖按登记代关联委派，只有原代成功证据且其前置已满足才能解除阻塞，失联、失败、换代或冲突都不能借用同名完成。计划仅在所有委派证据完整且无阻塞时完成；委派结算摘要仍只描述真实执行结果。

## AT24：声明与原登记同寿命

```text
原代 G 声明 A → 同代替换 B → 迟到普通状态 patch → 仍为 B
终态 G → 准备代 H（无声明）→ 原件回滚 → 恢复 G 的声明和依赖证据，重发控制凭据
                       └→ 真正续接或删除重登 → 不继承 G 的声明，旧依赖 stale
```

- 同一登记内只有 `assignWork` 可改声明；旧状态快照不能覆盖新文件归属。冲突使活持有者不可见时禁止据此重新分配。校验规范化后的路径仍须是工作区相对路径，Windows 同文件不因大小写重复持有。验收同时覆盖回滚、重登与旧 patch。

## 协调者异常退出后的收敛

```text
有关闭回调：捕获当前登记代 → runner 原关闭链（停止、清理、可重试）→ 已结算保持原判
                                                        └→ 同代残留 running/parked → Registry lost
进程消失：新 Runtime 空登记 → 校验历史父子与活动锚点 → 明确历史终态 / lost / 未核实缺口
```

- 只有 runner 关闭已返回或抛错后，才对关闭前捕获且仍属原协调者、原登记代的残留成员收敛；不能抢在 runner 之前改判，不能碰其他会话、非 Agent 工作或替换代。`lost` 表示执行权已丢失，不代表成功、失败、已停止或已完成清理；无报告和完成证据，唤醒等待者，撤销回传与 park 能力。保留关闭错误及原重试入口，不伪造生命周期事件、通知或历史落盘。
- 硬退出没有关闭回调。重启时只有当前 Registry 能证明在跑；历史 `running`、`parked` 即使带旧完成时间也只能为 `lost`，只有历史终态才提供 `metadata` 证据。锚点缺失、结构冲突或无法验证的历史保持 `incomplete`，不因有部分成功就报告全部完成。与当前代重名时以当前有效登记为准；不按时间推测进程存活，不为恢复主动发送消息或登记任务。

## V4 子代理展示

```text
活动分支 Agent 记录 + 持久 child 校验 → listSessionSubagents(..., true)
  → 复用一次元数据预读 + 读取当前 RuntimeAgentTeam.snapshot() → seedSubagents
registry → 已登记的 spawn / resume / stop；child 工作登记 → 父会话只读事件镜像
  → ProductProjection 同一事务更新 subagents → revision / state.updated
  → Desktop 连续流、Web/Mobile 快照与水位补帧（同一份投影）
```

- `running` 与 `ended` 的可选 `team` 只含 `coordinatorSessionId`、`branchGeneration`、`taskId`、`source: spawned | resumed | history` 和 `ownedTaskCount`。前两项来自当前父会话及分支；任务和来源取自同一 agent、child 及执行的登记。按快照中成员所拥有的任务计数，包含委派本身及当前 child 登记的工作，不计协调者任务，不按跨会话裸 taskId 去重。终态不继续持有 child 工作。无有效证据则省略字段，不由 row、命名或 Todo 猜测。
- 仅 V4 完整目录 seed 装饰已验证的子会话。冷读复用目录读取的运行元数据（包括有结构化输出的前台任务），按 Core 同一历史校验投影，只有结束摘要可用 `history`，不授予 `stopControl`。当代登记优先，父实例或分支不一致不得拼接；不因团队新增数据库查询。legacy `session/subagents` 分页 strict 结果和 TUI 不携带 `team`。
- Core 在对应生命周期上附带进程内只读归属事实，子工作登记在工具结果之后，按实际后台生命周期镜像更新，不转发子任务内容、不创建父后台工作。只在 V4 物化展示合同；不持久化第二份成员表。等待、阻塞和 parked 不丢归属；续接换执行、保留原工具锚点；旧执行、已撤销身份不更新新执行。单独计数变化沿用子代理 revision；重复值不递增，普通流式帧不读登记表快照、文件或数据库。

## CLI 验收（场景定义，非执行记录）

| ID | 输入和动作 | 应观察的事实 |
| --- | --- | --- |
| AT01 | 父子登记、混入另一父会话、旧分支、非 Agent 工作，切后台、park、结算、移除 | 成员与实际任务归属可区分；快照不可改写登记，旧快照不跟随变化，不泄露正文或句柄 |
| AT02 | 真实父 Runtime 派生子会话，再以同一 agentId 续接 | 同一子会话、不同 executionId、唯一成员，新的父工具来源；旧回传与旧执行的子任务不串入 |
| AT03 | 冷启动，读已有 transcript/metadata，遇到不完整或无终态记录，并发恢复或切分支 | 只读历史，无活能力；新登记胜出，旧读拒绝，失败占位不提高权限 |
| AT04 | 错父调用、运行时撤换执行或终结后回传 | 拒绝错误路由，不向协调者命令队列写入；正常回传保持同步确认 |
| AT05 | 真实派生、V4 seed、旧分页查询、冷重建 | V4 与当前登记一致，旧查询严格兼容；历史只读，不能恢复控制能力 |
| AT06 | 工作登记、重复镜像、park、停止、续接、旧执行迟到、撤销 | 只在语义改变时递增 revision；归属和计数随真实执行变化，不串分支、不泄露子工作内容 |
| AT07 | 重复读、子任务同名换代、park、终态、通知和续接 | 内容版本稳定；旧版本冲突，证据仅归本次执行；迟到更新不得复活或改判 |
| AT08 | child / execution 多重认领、重复 child 句柄、冲突历史和失败占位 | 热路径、事件和全量投影共用归属判据，无串账或重复计数 |
| AT09 | 恢复中原地改动已读或未读索引、撤销先前跳过的登记、篡改事件或迟到停止 | 拒绝跨代读取、缺口显式标记；无错误终态或残存事件事实 |
| AT10 | 空团队、协调者工作、park、完成、失败、失联、续接和冲突 | 同版结算只计委派；无伪成功，旧版复核失败，原证据不变 |
| AT11 | child 同名同执行号但父分支、父会话、连接或 agent 不匹配 | 旧清理句柄不读表、不计数，迟到回调不接管新执行 |
| AT12 | 恢复期间登记后移除、读取失败、活动分支排除或 child 被重新归属 | 不回灌、无旧证据、订阅可释放；真实冷恢复与 V4 复用同一投影 |
| AT13 | 终态提交、同名换代、迟到 patch | 双等待按原代释放；终态清理能力，结果不可重判 |
| AT14 | park/unpark、撤销、重复捕获、旧句柄 | 未换代不误取消；失去登记立即解除等待 |
| AT15 | 旧执行重登、带旧结算换代、续接准备失败 | 只允许紧邻原终态回滚，旧能力与旧结果不跟随新登记 |
| AT16 | 同名重建、换连接或工作区、伪造 turn、旧 child 表复用 | 控制、回调、事件和快照一致隔离，旧句柄不冲掉新工作 |
| AT17 | 重启遇到路径身份不符、非终态锚点、缺索引或回退记录 | 明确区分拒读、历史缺口和已剔除；恢复工具与 turn 锚点 |
| AT18 | 登记后修改日期和 trace、无执行号工作同名重登、倒置终态时间 | 版本与实际代际对应；非法时间无成功证据 |
| AT19 | 关闭抛错、期间结算、替换或重试 | 只收敛同代残留，等待解除，真实终态和原异常保留 |
| AT20 | 硬退出后混有已完成、parked、running 及不完整历史 | 仅有证据的结算计数，失联无执行能力、不回写；新登记胜出 |
| AT21 | 同号重登、同步发布时重入、旧取消/完成和重复捕获 | 旧凭据失效，新成员保持 running，旧事件和 child 表不跨代 |
| AT22 | 冷读原件混用 Windows 分隔符、非原件、已停止、换代或错父 | 仅原准备代恢复原来的历史终态，重试不挂在假 running |
| AT23 | 实际服务端登记声明文件与依赖、park/unpark、失败、完成及同名替换 | 版本可复核，冲突和环被拒，旧计划不改新代，依赖不借名解锁 |

专属回归：`packages/core/tests/agent-team.test.ts`、`packages/bootstrap/tests/agent-team-v4.test.ts`。共享 schema 由协议层定义，界面消费、Agent 工具 schema、执行资源治理和 Workflow 版本计划不在这条服务端边界内。

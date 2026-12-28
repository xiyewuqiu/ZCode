# 子代理成员等待：`await_members`（Wave 1.3）

状态：实现与回归源码更新中（2026-12-26），不代表已运行验收。上位规格：`docs/specs/desktop-agent-evolution.md` §4.1、§6.1、Wave 1.3。

## 1. 范围与可见性

| 项目 | 内容 |
| ---- | ---- |
| 入口 | 一个新工具 `await_members`：一次调用等 N 个成员（后台子代理 / 后台任务）到达终态 |
| 变更层 | `@zcode/contracts` 的工具 schema + `core/src/tool/handlers/` 的 handler 与注册 + `runtime/helpers/tool-allowlist.ts` 的结构性可见性 |
| 不做 | 不新增任务/状态存储；不新增事件类型；不改完成通知通道；不给子代理派发或嵌套等待能力 |

可见性沿用现有 `TaskOutput` / `Agent` 的 allowlist 语义（按 `taskType` 推导的结构性禁用 +
用户 `toolAllowlist` 收窄），不新增开关：

| taskType | 注册 | 理由 |
| -------- | ---- | ---- |
| 缺席（主会话） | 是 | 用户明确要求「等这几个成员」时，主会话本轮内等是合法用法 |
| `interactive` / `fork` / `selection_side_chat` / `workflow_parent` | 是 | 主会话形态；没有成员时调用只会返回 `unknown`，不产生副作用 |
| `workflow_child` / `nested_workflow_child` | 是 | actor 必须在本轮内交出结果，本轮结束后没有读完成通知的一方（与 `TaskOutput` 同一理由） |
| `subagent_child` | **否** | 子代理的 `subagents.enabled` 为 false，不会再派发子代理；给它「等成员」等于把嵌套等待当成能力开放出去 |

`toolAllowlist` 收窄与 `toolDisallowlist` 照旧生效：显式不在白名单里就不注册，显式禁用也禁用。
Explore 工具集的白名单里没有它，因此 Explore 子代理拿不到。

## 2. 输入契约

```ts
{
  members: string[];              // 必填，去重前上限 32；会话/任务 id
  timeoutMs?: number;             // 默认 30000，允许 100..600000
  mode?: "wait" | "background";   // 默认 "wait"
}
```

- `members`：来自 `Agent` 工具结果里的 `backgroundTaskId` / `agentId`，或后台 Bash 的
  `backgroundTaskId`。**去重**（保序、按 trim 后比较）；trim 后为空的项被丢弃，全部为空时返回
  可恢复失败而不是空等待。未知 id **不猜、不新建任务**：原样出现在输出里，`status: "unknown"`。
- `timeoutMs`：整次调用的挂钟预算，所有成员共享一份，不是每个成员各一份。低于下限直接由
  schema 拒绝（不允许 0 预算的伪等待）；上限对齐 `TaskOutput` 的 10 分钟。
- `mode`：`wait` 等结果；`background` 立即返回，交给既有完成通知通道。

## 3. 输出契约

```ts
{
  mode: "wait" | "background";
  accepted: boolean;   // background 恒为 true；wait 恒为 false
  timedOut: boolean;   // 仅 wait：有成员在预算内没到终态时为 true
  members: Array<{
    member: string;    // 调用方给的 id（trim 后的那份）
    status: "running" | "completed" | "failed" | "cancelled" | "killed" | "stopped" | "lost" | "unknown";
    title?: string;        // registry 的 description
    summary?: string;      // 终态结果的一行摘要（≤240 字，代理对安全截断）
    outputFile?: string;   // Agent 仅可给出本次执行已写完并回读成功的终态报告；非 Agent 保留原语义
    error?: string;        // registry 的 error（≤2000 字）
    parked?: boolean;      // 非终态且 parked：在等自己的后台工作，不是卡住
  }>;
  message?: string;        // 可操作提示（未知 id / 超时 / 空 members）
}
```

- `status` 就是 `RuntimeTaskRegistry` 的真实状态闭集（`SubagentTaskStatus`）加 `unknown`；
  不新增、不映射、不折叠。
- 结果按 `members` 的调用顺序输出，形状固定：模型可以稳定解析，不需要读 XML 之外的旁证。
- `unknown` 表示调用开始时本 runtime 没有此 id，或当时等待的执行被移除、被换代且尚未取得其终态。不得从同 id 的新执行补结果。提示指出 id 的正确来源，不猜测、不新建。
- `timedOut: true` 时仍返回已经终态成员的结果与仍在运行成员的最新状态（partial），不返回空。

## 4. 唯一事实源

| 事实 | 所有者 | 读者 |
| ---- | ------ | ---- |
| 成员/任务状态、终态、outputFile、description、parked | `RuntimeTaskRegistry`（`InMemoryRuntimeTaskRegistry`，每个 runtime 一份） | `await_members`、`TaskOutput`、完成通知、后台任务面板 |
| 等待注册 | `registry.waitForTerminal` 内部的 waiter 集合 | registry 自己（`register` / `update` / `remove` 时结算） |
| 完成通知 | 既有 runner 入队通道（`task-notification`） | 父会话下一轮输入 |

禁止第二套任务表、状态镜像、todo 复制或轮询缓存。工具**只读** registry：不写 `notified`、
不改任务状态、不注册任务。

## 5. 等待时序与清理

`wait` 是 promise 化的，不 sleep、不轮询：

```
模型: await_members(members=[a,b], mode=wait)
  │
  ├─ registry.get(a) 已终态 ────────────────────────► 直接投影，不注册 waiter
  └─ registry.get(b) 非终态 ──► waitForTerminal(b, signal=内部 controller)
                                     │
                     b 终态 register/update │        超时 / 调用方 abort
                                     ▼                    ▼
                            resolve(b, 终态快照)     controller.abort()
                                     │                    │
                                     └─ 全部结算或中断先到 ◄┘
                                                  │
                   仅内部超时刷新尚未结算且仍同代的成员；取消或其他异常不返回 partial
                                                  │
                 finally: clearTimeout + 移除调用方 abort listener + abort 残余 waiter
                                                  │
                        按首次观测的执行身份投影；迟到的端口结果不再写入本批
                                                  │
                              调用方 abort ? 抛 AbortError : 返回结果
```

- 超时与调用方取消复用同一个内部 `AbortController`。`waitForTerminal` 的 waiter 在 abort 时
  同步摘除自己（`removeWaiter`）并因 `{ once: true }` 摘掉自己的 abort listener，所以一次
  `abort()` 就清掉全部监听：**完成、超时、取消三条出口都不留 listener**。
- 外部 `AbortSignal` 只挂一个 listener，`finally` 里移除；handler 结束（无论返回还是抛错）后
  `getEventListeners(signal, "abort")` 必须为 0。
- 定时器只在 `finally` 清理，不跨调用残留。

## 6. 边界语义

| 场景 | 行为 |
| ---- | ---- |
| 全部成员已终态 | 立即返回，`timedOut: false`；不注册任何 waiter |
| 未知 id | 立即参与输出（`unknown`），不等待 |
| 重复 id | 去重，只输出一次 |
| 成员 parked | 状态仍是 `running`（`parked: true` 标出来）；继续等，直到它解除 parked 并终态 |
| 成员在等待期间被 `registry.remove` | waiter 结算为 undefined，输出 `unknown`（it 已不在 registry） |
| 预算耗尽 | `timedOut: true`，未终态成员按当前状态输出（通常 `running`），提示说明完成通知仍会到达 |
| 调用方 abort / 工具取消 | 抛 `AbortError`；不返回 partial（取消不是超时） |
| 本 runtime 没有 registry | `ConfigurationError`（装配错误，不是模型输入错误） |

`background` 模式不做任何等待：立即返回 `accepted: true` 与各成员**当前**状态。后续完成仍走
既有完成通知通道，**不新增事件类型**、不加轮询、不改 `notified`。

## 7. 与完成通知的关系

- `wait` 合并同一调用的交接，不另发汇总通知。去重后的成员共享一个预算、一次工具返回，按调用顺序给出真实终态、已取得的报告摘要（含失败前最后的有效正文）、原始失败原因与已验证指针。已结算的快照优先于后来的移除或同 id 新执行；已移除与起初未知的成员不借用后来登记的结果。非取消的 waiter 错误须向上报告，不能伪装成成功；取消优先于已终态、空等待与后台快路径。
- 工具不写 `notified`、不追加父命令。活动轮由原命令队列在工具批次后吸收各成员带车道快照的通知，不按成员重新启动模型；空闲时沿用已有队列的批次边界，不为等晚到的成员延迟已完成的通知。`background` 和超时后仍未结束的成员不附加订阅、轮询或第二个唤醒源。`TaskOutput` 的认领语义不变。

### 7.1 报告发布屏障

```text
child 完成 / 失败 → 可选 todo 快照 → runner 按 taskId + executionId 在 registry 认领收尾（仍 running）
    → 异步落盘 output.txt / task.output 并回读报告 → 写终态 metadata
    → 复核执行身份 → 同步提交终态（唤醒 waiter）+ 后台通知入队 → 终态事件 → 向 owner 报告 I/O 异常
先到的 Stop → 同步提交 killed、取消后台 child、入队无指针通知 → 停止产物 → 终态事件 → 报告异常
```

- 认领收尾后不接受 Stop、再投递或同 id 恢复；未认领、已停止、执行身份失效的路径不能二次发布。不得在可观察的后台终态与通知入队之间 `await`，也不得先唤醒再发修正通知。停止不等报告；`parked` 是中间状态，二者均不附报告指针。
- 启动回执、运行中快照的输出位置用于定位执行目录，不证明当前报告已就绪。写入或回读失败时保留真实 completed / failed、原始错误、正文预览和事件，通知、截断提示、终态快照及事件不含文件指针；不借用上次执行的旧文件。失败若有部分报告，文件须包含该正文，不能只写错误却指向所谓完整报告。冷恢复占位不证明可读。截断说明也计入 4000 字，超长路径改用无路径说明。

### 7.2 取消、异常与去重边界

```text
后台启动 / 续接 → runner 注册执行 → Spawned 写入 → 就绪即解绑调用方 → 后台独立运行
    调用方先取消 → 拒绝启动 / 续接失败 → 撤销本次登记或恢复原快照 → 若 Spawned 写成则配对结束事件
    单项 Stop 先提交 → 只保留 Stop 的 killed 与结束事件；owner 仍等真实 child 及清理完成
运行中 → 首次 parked → 解除 parked → 可再次 parked；认领报告 / 终态后拒绝迟到回调
```

- 本节约束本次 CLI runner、通知格式与工具投影，覆盖旧版「先发通知再写报告」时序；不改工具 schema、权限、协议或历史重放。前台结束等待即撤掉自动转后台定时器。就绪回调可重入但同一执行只发一次 Spawned；未就绪时取消不等 child 返回，不伪造启动回执或交接。没有成功交接的续接请求不覆盖原结果。父信号不再取消已交接的后台执行。
- 同一执行连续 parked 回调只投影一次；等待自身 Agent 的原有静默规则不变。中间通知不认领终态；入队异常不写 `notified`，不得重投；回调重入不得修改新执行。后台结束事件依次尝试，前项失败不能阻止后项，收尾错误在事件尝试后交给 Stop 调用方或 owner。资源关闭失败可重试，不重发已提交终态。
- `await_members` 以调用时的 taskId、executionId、分支为界；已得终态保留摘要，但同名新执行可复用目录，故换代后不再给出旧报告路径。非 Agent 的实时输出不受报告屏障影响。只允许内部超时转 partial，其他拒绝（含无错误值）取消其余等待并抛出；调用方取消优先。等待只消费一个批次，不增加父队列写入或监听。

### 7.3 消息接收与批量交接的边界

```text
调用方取消 → 启动 metadata / 就绪等待立即退出 → 按执行身份撤销登记；在飞写入仍由 owner 跟踪
child 结束 → 关闭本次 sink 与 parked 回调 → 读取可选 todo（Stop 仍可胜出）→ 报告屏障
同一工具批次 → 各成员独立提交并入父队列 → 一份有序等待结果 + 每条原通知 → 父模型一次续跑
```

- `SendMessage` 只投给本父会话对应的成员。调用前已取消不进入投递；消息正文原样交给 sink，不拼接预览、不合并同文消息。只有 sink 确认 steer / 新轮或续接就绪才按对应方式回执。未接收要明确失败、不能伪报 queued；已接收后即使执行随即结束也不能自动重投。未声明投递方式的兼容端口只报告接受，不推断入队。工具 schema、权限和队列所有者不变。
- 启动写入与 child 清理均不能被取消等待冒充为已经完成；未结束时禁止恢复同一成员。就绪入口包括同步重入也只发一次 Spawned。旧 child 在等待 todo 期间不能再接消息或发送中间进度。报告回读不符（包括续接读到旧正文）与回读失败同样处理。
- 合并的是父轮调度，不是消息。通知的失败原文在整块超限时才缩为有界预览，保留闭合标签和本次报告，不能吞掉下一条通知。`await_members` 模型投影在常规 XML 超出 64,000 UTF-8 字节时改为紧凑预览，优先保留每个完整 id、真实状态、parked、失败与报告摘要，并明确提示缩小查询；不截断路径，不改结构化结果，不绕过执行器预算。若仅 id 等必需内容已超限，仍由执行器明确拒收。

### 7.4 同批通知与取消的回归边界（2026-12-27）

```text
同一执行 parked → 新轮接收消息 → 再次 parked → 结束并撤下 sink → 回读本次报告 → 终态
父队列保留每条中间通知及终态 ──────────────────────────────────→ 一次活动轮续跑
启动写入中取消 → 立即撤回本次登记 / 恢复旧快照 → owner 等实际写入退出后才准续接或关闭
```

- 以执行和 parked 区间区分通知，不按相同 taskId 或正文折叠；跨轮接受的正文逐条保留，不能投递给其他父会话。child 退出后不再接受新消息、注册新 sink 或发布 parked。[后台收尾](../../apps/zcode-cli/packages/core/src/subagent/runner-settlement.ts)在读取 Todo 前已为原登记认领报告写权，同代迟到的 Stop 不能再抢占终态；同号重登的控制权不受旧认领影响，见[团队收尾合同](./agent-team-runtime.md)。同步重入就绪回调也不得重复写 Spawned。
- 已取消的启动不发起磁盘写入。续接写入中取消与就绪前取消同样返回未送达，外层撤销等待不释放实际在飞写入。已启动的消息投递以 sink 回执为准，不因取消再投。
- 回读旧正文按不可读处理。失败通知即使转义后超过通用整块上限，也须保留闭合 XML、原始原因的有界预览及本次可用的部分报告。批量交接按转义后的实际 UTF-8 大小收窄，不能截掉末尾 parked 成员或拼出半条路径；同代已撤回的报告位置也不再下发。

### 7.5 交接期间的重入与取消（2026-12-27）

```text
同一父调用重入运行中 sink → 共用在飞回执 → 清除在飞项（不同工具调用、不同轮仍分别投递）
parked A → 同步解除 / 再次 parked B → 只允许仍有效的区间发中间通知
冷恢复读取 → 取消先到即返回未送达；迟到读取仅由 owner 回收，不登记、不投递
热恢复读取定义与目录 → 复核原登记 → 登记新执行 → 就绪；登记中被停止 / 换代则不再写 running
报告写权 → 复核执行 → 写完两份输出并回读报告 → 终态与通知 → 结束事件退出后才可恢复
```

- 本节是本次 CLI 工具链的增量约束，handler、runner 沿用既有契约、权限、事件与父命令队列。工具不调模型、不增加通知；父轮按既有队列边界合并，不能要求每个完成都单独触发推理。只有就绪后、实际 child 退出前接受 sink 和 parked。相同执行、父轮、工具调用及同一条消息的并发重入只投递一次，不按正文去重，不缓存已完成调用。兼容端口没有 `delivery` 时不得沿用旧文案承诺排队。
- 前台终态可先交给 waiter，但旧 `SubagentStopped` 未退出前也拒绝恢复。登记表的同步订阅可能立即更换执行；失去报告写权不得再开始后续产物写入或发布旧终态。写任一输出失败均不得下发报告路径；超长或含换行的路径不进入通知的任一位置，超长可选工具编号不能破坏通知闭合。
- `await_members` 只观察本父会话的 Agent，兼容未标父会话的旧条目。各 waiter 挂入前复核首次执行，避免前一项的同步回调把后项换成一个永不完成的新执行。移除、错归属、换代为 `unknown`；明确返回仍在运行的同代 waiter 属于端口错误，不得伪报整批完成。取消后不再挂后项，仍统一释放整批监听。

### 7.6 子会话物化独占（2026-12-27）

```text
目录 / 历史 / 冷恢复查找 → 只读，不预留
前台 / 后台 / 热续接 / 冷续接 → team 核验本次委派 → sessionStore.registerSessionRuntime(childSessionId)
    → 再验执行、父分支和取消 → 构造 child → 持久化或恢复 → 就绪 → 执行
    → child.close 排空 → 释放同次预留返回的句柄 → 移出 owner
```

- standalone resume 与默认子 runtime 必须竞争同一份 presence；不通过查询判空代替独占。无该可选端口的内存环境保留原 owner 约束。预留失败不得构造、恢复或唤醒；历史投影与只读占位不能持有执行权。
- 预留等待期间取消、换代或构造失败，拿到的凭据仍须交回。已物化实例先排空再交回，结果和通知不等待后台清理；关闭或释放失败保留原句柄让 owner 重试，不重复关闭已排空实例，不按 child id 释放后继。回归源码覆盖新建、冷热恢复与独立恢复争用、迟到预留、释放重试、只读恢复。

### 7.7 交接点复核（2026-12-27）

```text
查到终态 → 读取定义 / 输出目录 → 复核原登记与取消 → 登记并复核 → 允许写启动元数据
取得 child 预留 → 模型工厂 → 复核委派与取消 → 物化 / 恢复；失败仍由原 owner 释放
认领报告 → 订阅返回后复核 → 主文件 → 复核 → 副本与回读 → 队列内复核 → 写终态元数据
```

- 不能用 `update` 模拟换代；回归应通过 `register` 或移除后重登改变登记。已发起的写入不伪称可以撤销，丢失写权后禁止再开始下一项写入或发布旧通知。读取定义时被换代的热续接不能覆盖新执行，登记回调先 Stop 时不再补写 running。
- 批量等待只读登记。可取得登记代号时，即使删除重建复用了相同执行号、时间和路径，也不得挂到后继执行或返回它的文件。已有的终态摘要保留；投影阶段发生的调用方取消同样优先于返回结果。

### 7.8 关停屏障与原凭据重试（R23，2026-12-27）

```text
child 结束 → 撤销本代 sink → 等待在途 SendMessage 退回 / 复核执行身份 → child.close
旧代释放原 token 失败 → 保留原 owner 与 token → 同父续接按需串行重试原 token
                                          └── 成功后才允许 register 新代；失败不清除、不释放后继
```

- child 关闭开始前必须撤销本代 `SendMessage` sink，并等待已经进入 sink 的调用退出；sink 的 `no_active_turn` 重试每次都复核撤销标志和执行身份。撤销后不得再调用 steer、开始 parked 新轮或向关停 runtime 追加 `TurnSteerRejected`；不依赖固定延时判断关闭完成。
- sink 的撤销、在途调用屏障和 child 关闭只属于原 `executionId` / 登记代号。旧 sink 的迟到回调不得覆盖或操作同 `agentId` 的新代；新代的 sink 不受旧代关停影响。
- child 已真实 `close()` 成功后，释放预留返回的原凭据若暂时失败，owner 必须保留该精确凭据；不得提前释放、按 child id 清除或触碰后继预留。只有同父会话下一次续接按需触发的串行重试可以再次使用该凭据；重试成功后才继续新代登记，失败原样返回并保留重试能力。
- 默认登记表在同步通知订阅者前固定本次登记代号，由 `register` 返回。runner 用这一代号约束启动、消息、取消、报告和结束事件，不能按同号重新获取。热、冷续接登记都传入准备前的原快照，回滚只交回该原件；兼容没有登记代号的外部端口。
- 释放重试沿用原 owner 的清理屏障，同一时间只允许一次释放；并发续接不得重复取得预留。等待中取消或换代不能继续启动。父 owner 关闭仍能回收失败句柄；只有实际排空的实例可由同父续接触发重试。

### 7.9 原代等待与通知交接

```text
wait 绑定原登记 → 终态提交 → 同步尝试父队列交接 → waiter 微任务 → 保留原摘要并复核路径
               └→ 先撤销、替换或切离活动分支 → 结束旧等待，不观察新登记
```

- 无 executionId 的旧式登记也必须按起始时间、分支及登记凭据隔离。终态后移除或换代可保留已交付摘要，不转交旧文件路径。切离活动分支只结束观察，不替原任务发通知或写终态。验收覆盖不返回的 waiter、终态与同号重登交错、队列交接异常和回调重入。

### 7.10 跨进程终态交接屏障（2026-12-27）

```text
RuntimeTaskRegistry 提交终态事实
        → 同步生成该终态的通知载荷并尝试入父命令队列
        → 释放同代 waitForTerminal waiter
        → 旧 execution 的迟到回调 / sink / waiter 全部失效
```

- Registry 的终态、报告指针、parked 和 waiter 仍是唯一事实；跨进程只传递 `taskId + executionId + registration` 以及版本化通知元数据，不传递第二份成员表、正文账本或路径推断。`await_members` 只观察首次绑定的登记代，移除、换代、错分支和取消均不能借用同名后继。
- 终态提交必须先完成报告写入与回读复核，再同步尝试既有父队列通知，随后才唤醒 waiter；通知入队失败不得回写 `notified`、不得伪造报告指针、不得让 waiter 观察到未通知的修正终态。已终态快照一旦交付，迟到通知只能被丢弃，不能重发同一终态或操作新代 sink。
- `wait` 的超时是唯一允许返回 partial 的出口；调用方取消、内部 waiter 错误、终态交接失败和跨进程连接丢失都必须撤销同批剩余等待并抛错。`background` 只返回当前 registry 快照，后续通知继续走原通道，不新增事件或 open-set。
- 关停先撤销原代 sink 并等待在途调用退出，再关闭 child；旧代释放失败保留原凭据，不能按同名 task 清理后继。父会话后续续接只能串行重试原凭据，成功后才登记新代。

## 8. 验收

`apps/zcode-cli/packages/core/tests/await-members-tool.test.ts`：

- 全终态立即返回（零 waiter）+ 状态的真实闭集投影 + title/summary/outputFile。
- 超时 partial：终态成员照常返回、运行中成员 `running`、`timedOut: true`、提示可操作。
- `background`：立即返回 `accepted: true`；返回后 registry 仍可更新（完成通知通道不受影响），
  且不写 `notified`。
- 未知 id / 重复 id：去重、`unknown`、registry 条目数不变（没有新建任务）。
- abort：抛 `AbortError`，且调用方 signal 与内部 waiter 上都不留 listener。
- listener 清理：正常完成、超时、abort 三条出口分别断言 `getEventListeners(...) === 0`。
- 已是终态：不注册 waiter（不产生等待信号）。
- parked：`running + parked` 继续等待，解除后返回终态。
- 可见性：主会话注册；`subagent_child` 不注册；`workflow_child` / `nested_workflow_child` 注册。
- 模型面文本：`<await_members>` 块稳定、转义后不破坏块结构。
- 合并交接：乱序完成、失败、取消和运行中成员共用单次结果；同 id 重登不串执行，非取消异常不吞，工具不派发额外通知。
- `subagent-startup-stop.test.ts`、`subagent-background.test.ts`：卡住报告写入时不可见终态或通知；回读失败、产物写失败、超长失败部分报告、停止与正常完成竞争、恢复后执行换代均只结算所属执行。另用实际父 runtime 的模型调用计数约束活动轮合并。

- `subagent-parked.test.ts`、`subagent-cold-resume.test.ts`：报告未提交时撤销旧 sink，等待已进入的 steer 返回，不再追加拒绝事件；在途重试与后继互不干扰。原凭据释放失败后同父续接先重试，未完成时不得再次预留或重复关闭。
- `subagent-background.test.ts`：登记订阅、启动失败和 todo 读取期间，同一执行号被移除重建，旧调用不得重捕登记、清掉新 sink 或向新代写终态。

## 9. 不做

- 不引入 jcode 的 swarm 车道/软中断；本工具只等状态，不投递消息。
- 不做轮询式实现，也不为「等不到终态」加兜底分支。
- 不把 `await_members` 加进 `subagent_child`（嵌套等待不是本 Wave 的能力）。

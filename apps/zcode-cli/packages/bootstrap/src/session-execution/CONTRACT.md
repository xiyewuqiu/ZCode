# 会话执行公共材料

原生 V4 handler 曾从旧协议目录获取请求鉴权投影与收尾租约，导致协议依赖方向倒置。两种入口共用这里的协议无关能力，旧协议只保留重导出以兼容存量调用方。

`index.ts` 是调用入口，`contract.ts` 定义输入、结果和所有者。`execution-state.ts` 在原 record 上定位唯一的执行状态并观察实时开轮；`execution-target.ts` 捕获和复核取消目标；`turn-lease.ts` 负责 prompt 的准备、接替与收尾，只有收到 Core 启动回执才推进水位。三者共用同一实例身份，不按会话号查找替身。`residency-lease.ts` 的引用计数与轮次水位相互独立。

## V4 与 legacy 共用的执行身份与收尾边界

依照[中央执行与多端接入合同](../../../../../../docs/specs/desktop-agent-evolution.md#41-中央执行与多端接入的验收合同目标非验证记录)，原 record 是执行水位和 `residencyFinalizationCount` 的唯一所有者；只有 CommandInbox / Core 决定是否启动，收尾引用不充当调度锁。单次鉴权不进入持久化 intent。

```text
CommandInbox → 校验原 record / runtime → 同步持有收尾引用 → Core sendInput
  ├─ queued / rejected / 抛错 → 撤销本次临时归因，不进位、不夺取前轮身份
  └─ started_turn → 原 record 单调进位，关联 Core turnId / foregroundExecutionId → ACK
                    └─ completion → 仅当前轮恢复归因并广播 → 排空本实例投影 / publisher
                                                              → 释放本次引用 → 再判定可回收性
取消入口 → 捕获 record / runtime / 轮次 / 前台执行 / controller → 再校验 → 仅中断原目标
```

- 同一实例只在取得 `started_turn` 后推进执行轮号；保留最新水位，不以可重复的 inputId、队列项原 admissionSeq、回滚后可复用的历史 turnNumber 或墙钟当作取消令牌。不创建第二个命令队列、运行时注册表或线上协议字段。换实例靠原对象身份隔离；执行水位不持久化、不参与历史回放。
- `captureSessionExecutionTarget` 在异步操作前取原目标；跨等待后若实例、轮次、Core 当前 turn、前台执行或 controller 已变化，旧取消失效。不得跨等待重新读取新 controller 执行 abort，重复取消无效。Core 的 `expectedForegroundExecutionId` 和取消 epoch 仍须校验。
- 已有轮次持有归因时，后续入队或拒绝不能临时覆盖它。新开始的轮次接替前先撤销旧归因；旧 completion 无权恢复旧值、广播成功/失败或触发新队列。旧实例只结算自己的引用，不按同名 session 操作替代实例。
- ACK 不等待 TurnStarted、投影或发布。`drainSessionExecution(record)` 是安装了 V4 gateway 的宿主收尾钩子，只排空原实例已提交的工作，不等待其他会话、慢订阅者 ACK 或 CommandInbox 自己。桌面连续转发与 Web 远端快照/补帧共享这条边界；取消、失败和广播异常同样等排空结算，失败可观测，不能当成成功。重复释放不影响后轮。
- legacy `session/send` 沿用外层同步持有的收尾引用及先 ACK 的兼容语义，Core 回执才推进同一个水位。`session/stop` 读目标后、暂停目标后分别复核；执行终态还要在异步快照生成后再判一次，不能带着新 revision 发布旧状态。
- `scope.started(turnId, completion)` 以 Core 的真实完成 Promise 绑定本轮租约，首次绑定为准。即使提前或重入 `finalize`，也要先等它结算，再归还归因、发布和排空；调用方一直持有同一份 residency 引用，不新增 busy 锁。兼容已自行 `await admission.completion` 的 legacy 入口。原始执行结果由 `admission.completion` 暴露，生命周期 Promise 单独报告收尾错误，发布和排空都失败时按发生顺序保留两个原因。
- `started_turn` 的代际屏障不依赖后续 Core 身份查询成功。身份查询失败不拒绝已接受的输入、不让旧回执或旧取消接管；等待真实完成后清理并排空。queued / rejected 不因复用同一个 controller 而释放在跑轮的句柄。原 record 一经观察到换绑，即使挂回同一 app 也不可复活旧句柄，不可把上个 runtime 的临时归因当作新基线。
- `observeSessionTurnStart` 由原实例的实时事件入口在路由本 session 的 `TurnStarted` 时同步调用，按该实例的原始 `sequenceNumber` 去重；不接历史回放、子会话或投影重建。它只封闭旧取消窗口（含同一个前台执行内部的连续轮次），不替代 Core admission、不额外推进 prompt 水位，也不把 ACK 绑到事件到达时间。

```text
原 record → 持有引用 → 准入 → started(turnId, completion) → completion 结算
                          实时 TurnStarted → 旧取消失效       ↓
                释放引用 ← 原实例排空结算 ← 仅当前轮发布 ← 归还归因与句柄
```

- 同步重入和跨 `await` 一样要复核写权。`started_turn` 接线期间旧 Stop 不得命中；注册表或 Core 身份读取若同步触发后轮准入，外层返回不得覆盖已提交的后轮水位、归因或句柄。旧轮发布前、Stop 执行前复核原实例和原代。V4 接替仍在收尾的 legacy 轮时仅撤下上一轮登记的句柄，不接管后来的临时登记。
- `finalize` 先登记唯一结算 Promise；绑定中重入的收尾等该同步接线退出，发布与排空回调重入也不得自等。即使旧轮已失去发布权、排队或拒绝已返回回执，原实例仍要等 `drainSessionExecution` 确认事件提交、终态持久化与本地发布排空后才释放；排空失败独立报告，不伪造执行结果。已换绑时不能借同名宿主排空新实例。
- 回归源码覆盖迟到成功/失败、同名实例替换、旧取消、排队或拒绝不进位、同步回调换代、提前收尾、排空阻塞与复合失败；源码不等于运行通过。

### 单一在飞轮与交接

```text
原 record / runtime → Core started_turn → 唯一当前轮（turnNumber + 1）
    实际 completion 成功或失败 → 旧 Stop 失效 → 归还临时字段 → 当前轮发布
    → 原实例事件 / 投影 / publisher 排空结算 → 本轮放权 → 调用者归还驻留引用
    期间 Core 已接纳后轮 → 后轮独占写权；前轮只等自己的收尾，不得释放后轮
```

- `readSessionExecution` 返回最后确认的不可变水位，不代表仍在运行。运行、收尾、已结算属于同一代；收尾中不阻止 Core 新准入，不用归因字段或 controller 充当租约。归还 controller 先于 ready 广播，放权晚于排空；发布和排空异常也执行同一结算。
- 两入口准备顺序不是 Core 执行顺序。附件准备或输入历史写入会交错；早准备的回执只有在 Core 当前 turn 明确匹配且不同于已登记轮时，才能越过较新的准备序号。保留已接纳的最大准备序号，空闲后迟到的中间回执不能倒灌。重复 started、入队、拒绝不计轮。
- 只要观察到 controller、Core turn 或前台身份换过，旧代所有取消目标都作废，标识恢复也不复活。临时准入不得覆盖 Core 在飞 turn；校验期间实时开轮则不得发送旧终态。独立的 compact / goal 在旧 completion 回调之前或排空期间接替，原轮归还归因、结算均不撤销新目标。回归见 `tests/session-execution/turn-handoff.test.ts`。
- 真实事件排空以既有 gateway 为准：`TurnComplete` 先到、前序原始事件尚缺时保持引用；补齐后等待投影提交衍生的终态写入，正常时本地出帧后归还，写入失败则按原错结算。`tests/session-execution/turn-handoff.test.ts` 串起 V4 prompt、真实乱序投影和本地订阅，不另建事件队列。

主动重启先封闭新准入、取消执行，然后通过 `waitForSessionResidencyFinalization` 等待原 record 的租约归零。等待者只观察原计数，不拥有第二份生命周期状态，也不通过超时判断安全释放。

## 当前任务审批切换权限

Core 的 `grantPermissionMode` 是任务授权入口，runtime 独占权限、授权事件和固定的目标队列。所选 guarded/yolo 通过同一事务写入：receipt schema 归 CLI contracts，队列入库归 SQLite adapter。原 receipt 键保持兼容，重试不能替换已提交模式。Bootstrap broker 只转交当前 session 的 interaction 并等待投影提交，不另存权限。

草稿没有 session 父行时，仅更新内存与发布授权事件；首发按当前配置保存。若外部活动已开始持久化，授权等待同一在途 Promise 后再判断路径。正式会话保留 execution/receipt 原子事务；重复审批复用原事件，不扩大目标、不覆盖后续用户选择。取消或持久化失败不发布成功；发布失败保留原授权供重试。

```text
审批 → runtime → 等待已有持久化 → 草稿内存 / 正式事务 → 授权事件 → 原投影提交
```

入口保留在 Core，复用原 runtime 内部依赖，不经 Bootstrap facade 引入反向依赖。回归见 `core/tests/permission-full-access.test.ts` 与 `bootstrap/tests/draft-permission-full-access.test.ts`。

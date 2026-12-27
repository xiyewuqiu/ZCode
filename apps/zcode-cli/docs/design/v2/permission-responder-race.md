# PermissionRequest Hook 与审批交互竞速（Permission Responder Race）

成熟度：`L3 Implementation Contract`。本文修订 `hooks.md` 决策优先级第 7/8 条与
`permission-broker.md` 运行时流程第 4 步的执行时序；两处旧文以本文为准。

## 背景（事故根因）

2026-08-26 实机事故：用户配置了同步 `PermissionRequest` command hook（vibe-island
桥接，matcher `.*`），该 hook 的实现是把权限请求转投到外部 UI 并**阻塞等待外部点击**。
旧时序下这是死锁：

```
core (permission-flow)            UI (v4)                     hook (vibe-island)
──────────────────────            ───────                     ──────────────────
emitPermissionRequested ────────► 确认窗已渲染
                                  （应答通道尚未建立）
await runPermissionRequestHooks ────────────────────────────► 外部 UI 展示，阻塞等待
        │                         用户点击 Start
        │                         resolveInteraction ──► ✗ no pending interaction（静默丢弃）
        ▼
（仅当 hook 无决定返回后）
permissionBroker.requestPermission ► 注册应答 deferred        ← 通道到这里才建立
```

三个叠加缺陷：

1. **时序缺陷（本文修复）**：确认窗对用户可见（`emitPermissionRequested` 已发出）与
   应答通道建立（broker 注册 interaction deferred）之间，串行夹着一个无上界的第三方
   hook。窗口期内的所有应答都被 `resolveInteraction` 按幂等语义静默丢弃。
2. hook 卡死时无任何逃逸：确认窗永久死亡，turn 永久挂起。`alwaysAsk` 的工具
   （`CreateWorkflow`）在任何权限模式下都走 ask 路径，因此必然暴露。
3. 残余风险（本文不修，见文末）：runner 在执行 hook 回调前 `await` 发出
   `HookRunStarted` 事件（`runner.ts`），该 await 不受 hook 超时保护；事件管线
   卡死时 60s 超时也救不回来。

## 设计决策

| 分叉 | 决策 |
|---|---|
| hook 语义 | 保留决定能力（allow/deny/modify），**不**改成纯通知的 async hook——那会让外部 UI 的点击永远无法回传决定 |
| 执行时序 | hook 链与 broker 等待**并发竞速**，先到的决定生效 |
| 首个决定 | 单一 settled 闩；晚到方的结果作废 |
| 败者处理 | 立即 abort（AbortSignal 传播到 hook 子进程 / broker 反向 RPC），**不等待**其收尾——等待会把卡死的 hook 重新变成阻塞点 |
| hook 链失败/超时 | 视为「该应答方退赛」：warn 日志 + 继续等 broker，**不再**转成 deny。辅助应答方的故障不应替用户做拒绝决定 |
| 无 hook 配置 | 竞速退化为 broker 单边等待，行为与旧路径逐字节等价 |
| 策略型强制拒绝 | 归属 `PreToolUse` hook（在确认窗出现前即可 deny，不参与竞速）；`PermissionRequest` hook 的定位收敛为「另一个应答面」 |
| 败者外部 UI 收尾 | v1 仅靠 abort → 子进程终止；外部集成应把「被终止」理解为「已在别处应答」。独立的 `PermissionResolved` 通知型 hook 事件留作后续 |

## 新时序

```
core (permission-flow)            UI (v4 / TUI)               hook (外部应答面)
──────────────────────            ─────────────               ──────────────────
        ├─ 启动 broker 等待 ─────► 同步占位，恢复完成后登记可答（registered）
        ├─ emitPermissionRequested ► 确认窗渲染，点击随时可达
        ├─ 并发启动 hook 链 ──────────────────────────────────► 外部 UI 展示
        │
        └─ await 先到者 {hook 决定, broker 应答, broker 超时/取消}
                                  用户点击 Start
                                  resolveInteraction ──► ✓ 命中 deferred，竞速收口
        abort 败者 ───────────────────────────────────────────► hook 子进程收到 abort
emitPermissionResolved ─────────► 确认窗消除                   （外部 UI 应自行消除）
```

状态机（单次 ask 的竞速闩）：

```
            ┌─────────────── racing ───────────────┐
            │  hookPending: true   brokerPending: true │
            └──┬───────────┬───────────┬────────────┘
   hook 决定先到│   broker 应答先到│    broker 拒绝/超时/取消│
               ▼               ▼                     ▼
        settled(hook)    settled(broker)      throw（沿用旧 catch → deny）
        abort broker     abort hook           abort hook
               │               │
   hook 无决定/失败：不迁移状态，仅剩 broker 单边等待（hookPending: false）
```

## 契约

新增 core 内部模块 `packages/core/src/tool/executor/permission-responder-race.ts`：

```ts
interface PermissionResponderRaceInput {
  /** hook 链：resolve undefined 表示无决定（退赛）；抛错同样按退赛处理并回调 onHookFailure。 */
  runHooks: (signal: AbortSignal) => Promise<PermissionBrokerResult | undefined>;
  /** broker 等待：注册应答 deferred 必须在本函数调用内同步完成（既有契约）。 */
  requestBroker: (signal: AbortSignal, claimResponse: () => boolean) => Promise<PermissionBrokerResult>;
  signal?: AbortSignal;          // 外层 turn 取消，关闭竞速并 abort 双方
  onHookFailure?: (error: unknown) => void;   // hook 链抛错且 broker 仍在等待时回调（warn 日志）
}

interface PermissionResponderRaceOutcome {
  result: PermissionBrokerResult;
  source: "hook" | "broker";
}
```

语义细则：

```text
V4 / RPC → 原登记选定应答或撤销 → 同步 claimResponse → core 关闭 Hook → broker 返回结果或错误
完全访问 → 提交前取得同一闩 → 同代失败可重试（不再抢闩）→ 原登记复核后结算
turn 取消 → core 禁止应答与抢闩 → abort 双方 → 立即收口，不等待第三方
```

- core 持有每次 ask 的唯一竞速闩。bootstrap 不等 Promise 解包才抢闩；普通应答、RPC 失败、断线或同号替换都在原登记裁决时同步阻止迟到 Hook，不能把已失效的审批变成允许。仅原请求可复用已取得的闩；重复应答、旧 RPC 和旧代收尾不再触发抢闩。RPC 传输层只接收期限和取消信号，不持有抢闩或登记回调。
- 已取消时不启动任一方；启动时同步取消不再启动另一方。取消后不接受已排队的成功结果；broker 响应 abort 立即拒绝时保留原错，否则用外层取消原因结束，即使双方都不响应。已结算的胜者不被败者清理改写。同步抛错与 Promise 拒绝同义，已被取消的 Hook 不记退赛告警。
- `permission-responder-race.test.ts` 验收预取消、启动重入、双挂起、重复抢闩与同步异常；`permission-full-access-broker.test.ts` 验收终态同步占位、同号重挂、重试及旧响应隔离。

- `requestBroker` 拒绝（超时、取消、无 broker fail-closed）且 hook 尚未胜出时，
  原样上抛并 abort hook 链——与旧路径的 catch → deny 错误形态一致。
- hook 胜出后 broker 被 abort 产生的拒绝必须吞掉（那是我们自己的取消）；反之亦然。
- 败者的 promise 不被 await：必须挂 `catch` 防 unhandled rejection，其收尾由
  hook 超时（60s 默认）与 abort 传播兜底。
- `modify` 决定只可能来自 hook 胜出（broker 的 modify 走既有路径），沿用
  `recheckPermissionHookModifiedInput` 的修改后输入重校验。

## 兼容性与行为变化

1. **hook 链抛错不再 deny**（行为变化，有意）：旧路径 `runPermissionRequestHooks`
   抛错 → catch → 整次调用按 deny 失败。新路径记 warn 后继续等用户。理由：
   runner 已经把单 hook 失败/超时收敛为「无决定」，能抛到这一层的只剩基础设施
   故障（事件管线、admission 崩溃），它们与用户的审批意愿无关。
2. **TUI 提示可能先出现再被 hook 决定消除**：旧路径 hook 先行，hook 有决定时 TUI
   永远看不到提示；新路径 broker 立即启动，提示先出现、hook 决定到达后按
   `PermissionResolved` 消除。v4 桌面端本来就先渲染（事件先发），故此行为只是把
   两类客户端拉齐。broker 实现必须继续遵守「支持 AbortSignal、abort 清理 pending
   提示」的既有契约（`permission-broker.md`）。
3. **策略语义**：用户点击可能快于 hook 的 deny 决定。需要「用户不可越过」的强制
   拒绝必须用 `PreToolUse` hook（在 ask 之前生效）或 permission deny rule 表达；
   `PermissionRequest` hook 从此不保证先于用户应答。

## V4 审批登记与断线边界

```text
桌面 / 手机命令 → handler 提取归属 → V4InteractionRegistry 当前登记 → broker 提交 → 复核当前代和有效期 → 唯一应答
                                      └─ abort / 撤销 / 过期 / 换代 → 解除等待，旧提交完成不得再投递
```

- 登记表只裁决交互，不接管命令准入或连接生命周期。只有相同 session、owner、turn、kind 的重报可沿用问题倒计时；同 ID 换代不继承旧问题的定时状态。旧注销、旧信号、已排队的截止回调都不能消费新登记。已撤销的登记尝试不能挤掉活跃等待。暂停自动应答不暂停绝对过期。
- 命令必须匹配登记已绑定的归属；缺失或冲突的 owner / turn 不能替代有效身份。未绑定的旧 session 级登记保持兼容，不扩展 wire。反向 RPC 结束后由 broker 注销，不能仅凭注销推断用户拒绝；已知归属仍用于过滤迟到回包。
- 同代并发授权先占位再调用 broker，只提交一次，只有实际胜者获得 `resolvedBy`。提交失败允许当前代显式重试。断线清理（signal 或在途注销）、撤销、换代和到期必须结束本代等待，拒绝迟到的授权结果，不替 broker 宣称外部写入已回滚。提交前后均按 CLI 时钟检查有效期，不依赖定时器先执行。
- 验收见 `packages/bootstrap/tests/v4-native-interaction-background.test.ts`：断线重登、并发及重入授权、过期与撤销交错、旧代倒计时与注销隔离。已结算记录仅在进程内短期保留（五分钟、最多 512 条），同归属重复成功不再投递；取消和过期在保留期间明确拒绝，淘汰后按未知 ID 无副作用收口。

### Bootstrap 生产接线

```text
setNotificationSink → 本代连接信号 ─┬─ 与工具 signal 合并 → broker 读取/登记 → 反向 RPC 与授权提交
                                    └─ 命令入站锁定连接 + 当时的登记 → Inbox 等待 → handler 复核 → 应答
disconnectClient / 更换 sink → 撤销旧信号 → 摘除旧登记、唤醒授权等待，迟到回调不能改投新连接
```

- `ZCodeProtocolAgentServer` 决定连接代；登记表只在当前异步调用链传递该代及入站时的交互引用，不维护第二份准入队列。桌面与手机共享 Host，`clientId` 是回执来源，不是授权 owner；不从输入、最近订阅、投影或首个答复猜审批人。
- 普通权限、计划和 AskUserQuestion 取 `PermissionBrokerRequest.sessionId/turnId`（子代理保留路由会话与真实发起轮次）；MCP 取调用 trace，插件确认取 `PluginDiscoveryContext`。在第一次异步读取前捕获连接取消信号，不把反向 RPC 自身的中止当作断线。已断线请求不得重登或触发授权。
- 现有 wire 不带应答轮次。只有入站时捕获的同一登记能提供缺失的轮次；过了等待窗口不得按裸 ID 重查新一代，也不从父会话当前轮次反推子代理。显式不符仍拒绝。断线前已收到但尚未执行的旧命令、同连接等待中被替换的登记都不得操作新审批。无法凭现有 wire 区分换代后才首次到达的完全同 ID 旧意图。
- 既有 CLI 用例覆盖真实 server 断线与重挂、等待期间同 ID 替换、普通/授权审批的信号传播，以及旧 AskUserQuestion 异步读取结束后禁止重登。

### 登记、恢复与取消的交错

```text
工具 / 连接信号 → Registry 同步占位 → 撤销前代 →（问题恢复读取）→ 本代可答 → 发布 / 发 RPC
                       │               旧回调、迟到读取不得重新占位       │
                       └─ 撤销 / 过期 → 解订、唤醒等待 ← 同代首个有效结果 ┘
                                         └─ 已启动的读写独立排空
```

- `V4InteractionRegistry` 持有唯一登记。恢复中的问题可撤销但不可答；同连接复用 ID 也必须立即结束旧等待，不能等旧读取完成后才判代。重报继承倒计时还须匹配工具调用；持久化记录的 session、轮次、工具调用和交互 ID 必须与本次问题一致。只有队首的有效问题能自动提交空答案，审批、计划和插件没有自动批准路径。
- 以信号状态而非监听器调用顺序判定撤销。登记替换时先阻断旧回调重入，再开放新应答；普通应答、授权提交及其返回、RPC 回包均复核原登记。权限应答显式取消或拒绝优先于冲突的允许选项，完全访问只可提交到原会话实例。已经胜出的应答不被迟到的取消或回包改写。
- MCP 先登记再发布；撤销或拒绝不得发布允许。插件安装只接受有 UI 能力的原归属显式 `install`，登记撤销或替换也要解除等待；旧收尾不能清掉同号新卡。发布未完成时先收到安装选择，仍须同时满足原连接有效和发布成功，断线不等待未完成的发布。所有终态解除登记监听和计时，不把 RPC 的取消反向传给工具。
- 入站命令只保存代号，不保活登记回调。换代后即使新登记也已结束，旧命令也不能认领新回执。旧 RPC 同步中止期间，按 ID 的旧应答和撤销都不能命中新占位。模式切换命令在 handler 只转交模式，登记表仍须依据入站的 `cancel` / `decline` 阻止授权。授权只走登记时的 runtime 和投影网关；缺失提交能力不提供模式切换，在途换实例不得再投影、放行或把旧 RPC 转交新实例。
- 回归源码：`packages/bootstrap/tests/permission-full-access-broker.test.ts`，覆盖同连接读取乱序、取消监听同步重入、旧 RPC 与新登记交错、授权实例替换、倒计时隔离及插件/MCP 收尾。

## 测试要求

executor 级（`packages/core/tests/permission-responder-race.test.ts`）：

- hook 链永不返回时，broker 的 `requestPermission` 仍被立即调用（应答通道先于
  hook 完成建立——事故场景的直接回归）。
- hook 未决出期间 broker 应答 allow：工具执行，hook 链收到 abort。
- hook 决定 allow/deny 先到：broker 收到 abort，结果按 hook 决定收口，
  `PermissionResolved` 事件正常发出。
- hook 决定 modify 先到：修改后输入生效（沿用重校验路径）。
- hook 链无决定（返回 undefined）：完全退化为 broker 单边等待。
- hook 链抛错：warn 回调触发，broker 应答仍然生效，不产生 deny。
- broker 拒绝（无 broker fail-closed / 超时 / 外层取消）：错误形态与旧路径一致，
  hook 链收到 abort。
- 双方同 tick 决出：仅一个胜者，无重复 `PermissionResolved`。

runner 级（既有覆盖，不新增）：hook 超时/取消区分已由
`hook-runner-lifecycle.test.ts` 钉住。

## 残余风险（记录在案，本文不修）

- `InMemoryHookRunner.run` 在 hook 回调前 `await emitHookEvent(HookRunStarted)`，
  该 await 不受 hook 超时保护；事件管线卡死时 hook 链整体冻结。竞速让它不再
  冻结确认窗（broker 单边照常工作），但 hook 链自身的可观测性事件会缺失。
  后续可把 lifecycle 事件发射改为有界或非阻塞。
- 外部应答面（vibe-island 类）在败者路径只收到进程终止信号，没有结构化的
  「已在别处应答」通知；`PermissionResolved` 通知型 hook 事件留作后续提案。
